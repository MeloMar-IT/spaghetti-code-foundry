// The Security report section of a release-build run page (#1725). It draws the answer of GET /api/runs/:id/security-report (see
// src/server/api-security-gate.ts): the stories of the release, the result of each story's security gates, the findings they printed,
// the acceptances and what evidence is missing. Every value goes in as text, never as HTML. A run with no report shows nothing.
// Relative imports, so a test can load it.
import { plainServerText } from "./change-words.js";
import { h, mount } from "./dom.js";
import { timeText } from "./run-tabs.js";

export const SECURITY_REPORT_TITLE = "Security report";
export const SECURITY_REPORT_WORDS = {
  complete: "Complete: every change has verified evidence.",
  incomplete: "Incomplete: some evidence is missing. A check with missing evidence is never shown as passed.",
  unreadable: "The security report of this release cannot be read.",
  loadFailed: "The security report could not be loaded.",
  retry: "Try again",
  outside: "Outside approvals: not recorded by this Foundry.",
  showAll: "Show all",
  noChecks: "No security gate result.",
};
export const SHOWN_STORIES = 100;

const text = (v) => (typeof v === "string" ? v : "");

function checkLine(c) {
  const counts = [
    Number.isSafeInteger(c.newAtLevel) && c.newAtLevel > 0 ? `${c.newAtLevel} new at level ${text(c.level)}` : "",
    Number.isSafeInteger(c.accepted) && c.accepted > 0 ? `${c.accepted} accepted` : "",
    Number.isSafeInteger(c.newBelow) ? `${c.newBelow} new below` : "",
    Number.isSafeInteger(c.onBase) ? `${c.onBase} on the base` : "",
  ].filter(Boolean);
  return `${text(c.step)}: ${text(c.result)}${counts.length ? ` (${counts.join(", ")})` : ""}`;
}

function acceptanceLine(a) {
  const when = timeText(a?.at);
  return `Accepted${when ? ` ${when}` : ""}${a?.byYou === true ? " by you" : a?.by ? ` by ${text(a.by)}` : ""}: ${text(a?.reason)}`;
}

/** Pure. view: the answer of GET /api/runs/:id/security-report (or undefined). `all`: every story, not the first SHOWN_STORIES. */
export function securityReportModel(view, all = false) {
  if (view?.state === "error") return { show: true, text: SECURITY_REPORT_WORDS.loadFailed, retry: true, stories: [], total: 0, shown: 0, missing: [] };
  if (view?.state === "unreadable") return { show: true, text: SECURITY_REPORT_WORDS.unreadable, stories: [], total: 0, shown: 0, missing: [] };
  const r = view?.report;
  if (view?.state !== "ready" || !r || !Array.isArray(r.stories)) return { show: false };
  const stories = (all ? r.stories : r.stories.slice(0, SHOWN_STORIES)).map((s) => ({
    title: `#${s.issue} ${text(s.title)}`,
    run: s.runId ? `Run ${text(s.runId)}` : "No run found",
    evidence: text(s.evidence),
    complete: s.complete === true,
    checks: (Array.isArray(s.checks) ? s.checks : []).map(checkLine),
    findings: (Array.isArray(s.checks) ? s.checks : []).flatMap((c) => (Array.isArray(c.findings) ? c.findings : []).map((f) => `${text(f.level)} ${text(f.rule)} — ${text(f.file)}${f.line > 0 ? `:${f.line}` : ""}: ${text(f.message)}`)),
    acceptances: (Array.isArray(s.acceptances) ? s.acceptances : []).map(acceptanceLine),
    problems: (Array.isArray(s.problems) ? s.problems : []).map((p) => plainServerText(text(p))),
    notIncluded: plainServerText(text(s.notIncluded)),
  }));
  const sbom = r.sbom?.missing === true ? `SBOM ${text(r.sbom.file)}: missing` : `SBOM ${text(r.sbom?.file)}: ${text(r.sbom?.sha256).slice(0, 12)}`;
  const prov = `Provenance ${text(r.provenance?.file)}: ${r.provenance?.signed === true ? "signed" : "not signed"}`;
  return {
    show: true,
    complete: r.complete === true,
    missing: (Array.isArray(r.missing) ? r.missing : []).map((m) => plainServerText(text(m))),
    stories,
    total: r.stories.length,
    shown: stories.length,
    lines: [sbom, prov, SECURITY_REPORT_WORDS.outside],
  };
}

let counter = 0;

/** The section placed by evidencePanel({ report }). load: () => Promise<view>. It loads when built and when the run finishes. */
export function securityReportSection({ load }) {
  const uid = `sr${++counter}`;
  const body = h("div");
  const section = h("section", { class: "mb-16", "aria-labelledby": `${uid}-h` }, h("h3", { id: `${uid}-h` }, SECURITY_REPORT_TITLE), body);
  section.hidden = true;
  let seq = 0;
  let drawn = null;
  let all = false;
  let lastView;

  function storyNode(s) {
    return h(
      "li",
      {},
      h("p", { class: "wrap-anywhere" }, h("strong", {}, s.title), " ", h("span", { class: s.complete ? "pill ok" : "pill" }, s.complete ? "complete" : "incomplete")),
      h("p", { class: "muted wrap-anywhere" }, `${s.run} · evidence ${s.evidence}`),
      s.checks.length ? s.checks.map((c) => h("p", { class: "wrap-anywhere" }, c)) : h("p", { class: "muted" }, SECURITY_REPORT_WORDS.noChecks),
      s.findings.map((f) => h("p", { class: "muted wrap-anywhere" }, f)),
      s.acceptances.map((a) => h("p", { class: "wrap-anywhere" }, a)),
      s.problems.map((p) => h("p", { class: "muted wrap-anywhere" }, p)),
      h("p", { class: "muted wrap-anywhere" }, s.notIncluded),
    );
  }

  function draw(m) {
    section.hidden = !m.show;
    const key = JSON.stringify([m, all]);
    if (key === drawn) return;
    drawn = key;
    if (!m.show) {
      mount(body);
    } else if (m.stories.length === 0 && m.total === 0 && !m.lines) {
      mount(
        body,
        h("p", { class: "muted", role: m.retry ? "alert" : undefined }, m.text),
        m.retry ? h("button", { type: "button", class: "small", onClick: () => { reload().catch(() => {}); } }, SECURITY_REPORT_WORDS.retry) : null,
      );
    } else {
      const more = m.total > m.shown
        ? h("button", { type: "button", class: "small", onClick: () => { all = true; draw(securityReportModel(lastView, true)); } }, `${SECURITY_REPORT_WORDS.showAll} (${m.total})`)
        : null;
      mount(
        body,
        h("p", { class: m.complete ? "pill ok" : "pill" }, m.complete ? SECURITY_REPORT_WORDS.complete : SECURITY_REPORT_WORDS.incomplete),
        m.missing.length ? h("ul", { class: "flush" }, m.missing.map((x) => h("li", { class: "wrap-anywhere" }, x))) : null,
        h("ul", { class: "flush" }, m.stories.map(storyNode)),
        more,
        m.lines.map((l) => h("p", { class: "muted wrap-anywhere" }, l)),
      );
    }
  }

  async function reload() {
    const mine = ++seq;
    let view;
    try {
      view = await load();
    } catch {
      // shown, with a button to try again: a failed request is not "no report"
      view = { state: "error" };
    }
    if (mine !== seq) return;
    lastView = view;
    try {
      draw(securityReportModel(view, all));
    } catch {
      draw({ show: true, text: SECURITY_REPORT_WORDS.loadFailed, retry: true, stories: [], total: 0, shown: 0, missing: [] });
    }
  }

  return {
    build() {
      reload().catch(() => {});
      return section;
    },
    update(s, prev) {
      if (!prev) return;
      if (s?.finishedAt && prev.finishedAt !== s.finishedAt) reload().catch(() => {});
    },
  };
}
