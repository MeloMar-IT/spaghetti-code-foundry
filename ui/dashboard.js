import { api } from "./api.js";
import { h, mount, svg, table } from "./dom.js";
import { statusPill } from "./icons.js";
import { needsYou, nextList, waitingGroups } from "./next.js";
import { outcomesSection } from "./outcomes.js";
import { ownerLabel } from "./runs.js";
import { errorState, explainError, loadingState, staleNote } from "./states.js";
import { overviewPage } from "./templates.js";

const usd = (n, d = 2) => `$${(n ?? 0).toFixed(d)}`;
const pct = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : "—");

export function tile(label, value, sub) {
  return h("div", { class: "tile" }, h("div", { class: "tile-label" }, label), h("div", { class: "tile-value" }, value), sub ? h("div", { class: "tile-sub" }, sub) : null);
}

/** Single-series bar chart of daily cost: one accent hue, bars anchored to the baseline, hover tooltip per bar. */
export function costChart(days) {
  const W = 720, H = 180, L = 44, B = 22, T = 10;
  const max = Math.max(0.01, ...days.map((d) => d.costUsd));
  const nice = (() => { const p = 10 ** Math.floor(Math.log10(max)); return Math.ceil(max / p) * p; })();
  const bw = (W - L) / days.length;
  const yv = (v) => T + (H - T - B) * (1 - v / nice);
  const tip = h("div", { class: "chart-tip", "aria-hidden": "true" });
  const grid = [0, 0.5, 1].map((f) => [
    svg("line", { x1: L, x2: W, y1: yv(nice * f), y2: yv(nice * f), class: "grid-line" }),
    svg("text", { x: L - 6, y: yv(nice * f) + 4, "text-anchor": "end", class: "axis" }, usd(nice * f, nice < 1 ? 2 : 0)),
  ]);
  const bars = days.map((d, i) => {
    const x = L + i * bw + 1.5;
    const w = Math.max(2, bw - 3);
    const y = yv(d.costUsd);
    const hgt = H - B - y;
    const r = Math.min(4, w / 2, hgt);
    const path = hgt > 0.5 ? `M${x},${H - B} V${y + r} Q${x},${y} ${x + r},${y} H${x + w - r} Q${x + w},${y} ${x + w},${y + r} V${H - B} Z` : "";
    const show = () => {
      tip.textContent = `${d.day}: ${usd(d.costUsd, 3)} · ${d.runs} run${d.runs === 1 ? "" : "s"}`;
      tip.style.left = `${((x + w / 2) / W) * 100}%`;
      tip.style.top = `${(Math.min(y, H - B - 20) / H) * 100}%`;
      tip.classList.add("show");
    };
    return svg("g", { class: "bar-hit", onMouseenter: show, onMouseleave: () => tip.classList.remove("show") },
      svg("rect", { x: L + i * bw, y: T, width: bw, height: H - T - B, fill: "transparent" }),
      path ? svg("path", { d: path, class: "bar" }) : null);
  });
  const labels = days.map((d, i) => (i % 5 === 0 || i === days.length - 1)
    ? svg("text", { x: L + i * bw + bw / 2, y: H - 6, "text-anchor": i === days.length - 1 ? "end" : "middle", class: "axis" }, d.day.slice(5)) : null);
  return h("div", { class: "chart" },
    svg("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": "Daily cost, last 30 days" }, grid, svg("line", { x1: L, x2: W, y1: H - B, y2: H - B, class: "base-line" }), bars, labels),
    tip);
}

/** Every bar of the cost chart as a table row: day, cost and runs. */
export function costTable(days) {
  return h("details", {}, h("summary", {}, "Show as table"),
    table(["Day", "Cost", "Runs"], days.map((d) => h("tr", {}, h("td", { class: "mono" }, d.day), h("td", { class: "mono" }, usd(d.costUsd, 3)), h("td", {}, d.runs))),
      { caption: "Cost per day", class: "compact" }));
}

export const rateText = (ok, total) => `${ok} of ${total}, ${pct(ok, total)}`;

/** A rate as a bar and its percentage; the words ("12 of 15, 80%") are there for screen readers. */
export function rateBar(ok, total) {
  const w = total ? (ok / total) * 100 : 0;
  return h("span", { class: "rate" }, h("span", { class: "rate-track", "aria-hidden": "true" }, h("span", { class: "rate-fill", style: { width: `${w}%` } })),
    h("span", { class: "mono" }, h("span", { class: "sr-only" }, `${ok} of ${total}, `), pct(ok, total)));
}

/** A length of time in plain words: "less than a minute", "5 min", "2 h 10 min", "3 days". `up` rounds up instead of to the nearest. */
export function durationText(ms, up = false) {
  const round = up ? Math.ceil : Math.round;
  if (!(ms >= 60_000)) return "less than a minute";
  const min = round(ms / 60_000);
  if (min < 60) return `${min} min`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return min % 60 ? `${hours} h ${min % 60} min` : `${hours} h`;
  const days = round(ms / 86_400_000);
  return `${days} ${days === 1 ? "day" : "days"}`;
}

/** "Your turn in numbers": how long items waited for the owner, and what is missing from Your turn now and in the last 30 days. `c` is the answer of GET /api/clarity. */
export function clarityCard(c) {
  const title = h("h3", {}, "Your turn in numbers");
  if (!c || !c.sampled) return h("div", { class: "card" }, title, h("p", { class: "muted" }, "No sample yet. The first one is taken within a minute."));
  const lines = [];
  if (c.count === 0) lines.push("No item has waited for you yet (last 30 days).");
  else if (c.count === 1) lines.push(`1 item waited for you, for ${durationText(c.halfMs)}.`);
  else {
    lines.push(c.halfMs < 60_000 ? "Half waited less than a minute." : `Half waited ${durationText(c.halfMs, true)} or less.`);
    lines.push(`${c.count} items waited for you; the longest ${durationText(c.longestMs)}.`);
  }
  if (c.dismissed > 0) lines.push(`${c.dismissed} dismissed ${c.dismissed === 1 ? "item is" : "items are"} not counted.`);
  lines.push(`Waiting for you now: ${c.waitingNow ?? 0}.`);
  const now = c.missedNow ?? 0;
  lines.push(`Missing from Your turn now: ${now}${now > 0 ? " (should be 0)" : ""}.`);
  lines.push(`Times something was missing from Your turn, ${c.countSince ? `since ${String(c.countSince).slice(0, 10)}` : "last 30 days"}: ${c.missedRecent ?? 0}.`);
  return h("div", { class: "card" }, title,
    lines.map((l) => h("p", {}, l)),
    c.misses?.length ? h("ul", { class: "muted" }, c.misses.map((m) => h("li", {}, `${m.id} — ${m.status}${m.until ? "" : " (still missing)"}`))) : null);
}

const LIMIT_WORDS = { maxConcurrent: "Runs at the same time", maxRunsPerDay: "Runs per day", dailyBudgetUsd: "Daily budget" };

/** A limit in dollars; a small limit keeps its digits ("$0.001", not "$0.00"). */
const usdLimit = (n) => (n >= 0.01 ? usd(n) : `$${n.toLocaleString("en-US", { maximumSignificantDigits: 2, maximumFractionDigits: 20 })}`);

/**
 * "By user": per account runs and cost over 30 days, plus today's runs, runs active now and today's cost, each as
 * "value / limit" when a limit applies. An account at a limit gets an "at limit" mark. Lines come as the server sorted them.
 */
export function byUserCard(list) {
  const of = (text, limit, limitText) => (limit === undefined ? text : `${text} / ${limitText}`);
  const row = (u) => {
    const at = u.atLimit ?? [];
    const lim = u.limits ?? {};
    const mark = at.length ? h("span", { title: `At limit: ${at.map((f) => LIMIT_WORDS[f] ?? f).join(", ")}` }, statusPill("warning", "at limit")) : null;
    return h("tr", { class: at.length ? "at-limit" : "" },
      h("td", {}, ownerLabel(u.name), mark ? " " : null, mark),
      h("td", {}, u.runs),
      h("td", { class: "mono" }, usd(u.costUsd)),
      h("td", {}, of(String(u.today?.runs ?? 0), lim.maxRunsPerDay, lim.maxRunsPerDay)),
      h("td", {}, of(String(u.active ?? 0), lim.maxConcurrent, lim.maxConcurrent)),
      h("td", { class: "mono" }, of(usd(u.today?.costUsd), lim.dailyBudgetUsd, lim.dailyBudgetUsd === undefined ? "" : usdLimit(lim.dailyBudgetUsd))));
  };
  return h("div", { class: "card span-all" }, h("h3", {}, "By user"),
    list.length ? table(["Name", "Runs", "Cost", "Runs today", "Active now", "Cost today"], list.map(row), { caption: "By user", class: "compact" }) : h("p", { class: "muted" }, "No runs yet."));
}

/** GitHub Copilot reports no cost (#1697): a warning line when its steps ran, so nobody reads the totals as complete. Null when there are none. */
export function unreportedNote(u) {
  const n = u?.steps ?? 0;
  if (!(n > 0)) return null;
  return h("p", { class: "unreported-note" }, statusPill("warning", "not reported"), " ", `GitHub Copilot: ${n} step${n === 1 ? "" : "s"}, cost not reported (not in these totals)`);
}

/** "By AI account" (#1379): runs and cost per shared AI account, plus today's. Null when every line is the owner's setup. */
export function byAccountCard(list) {
  const lines = list ?? [];
  if (!lines.some((a) => a.account !== "")) return null;
  const rows = lines.map((a) => h("tr", {}, h("td", {}, a.name ?? a.account), h("td", {}, a.runs), h("td", { class: "mono" }, usd(a.costUsd)),
    h("td", {}, a.today?.runs ?? 0), h("td", { class: "mono" }, usd(a.today?.costUsd))));
  return h("div", { class: "card" }, h("h3", {}, "By AI account"),
    table(["AI account", "Runs", "Cost", "Runs today", "Cost today"], rows, { caption: "By AI account", class: "compact" }),
    h("p", { class: "muted" }, "A run that used two accounts counts on both lines."));
}

/** "By repository": runs and cost over 30 days, plus today's runs and cost. */
export function byRepoCard(list) {
  return h("div", { class: "card" }, h("h3", {}, "By repository"),
    list.length ? table(["Repository", "Runs", "Cost", "Runs today", "Cost today"], list.map((r) => h("tr", {}, h("td", { class: "mono" }, r.repo), h("td", {}, r.runs), h("td", { class: "mono" }, usd(r.costUsd)),
      h("td", {}, r.today?.runs ?? 0), h("td", { class: "mono" }, usd(r.today?.costUsd)))), { caption: "By repository", class: "compact" }) : h("p", { class: "muted" }, "No runs yet."));
}

/** A test time: "2.4 s", "24 s", "2 min 5 s". A very short one keeps its digits ("0.004 s"). */
export function secondsText(s) {
  if (s > 0 && s < 0.1) return `${s.toFixed(3)} s`;
  if (s < 9.95) return `${s.toFixed(1)} s`;
  const whole = Math.round(s);
  return whole < 60 ? `${whole} s` : `${Math.floor(whole / 60)} min ${whole % 60} s`;
}

/** "Slowest test files (7 days)": one table per repository. `data` is the answer of GET /api/test-times. */
export function testTimesCard(data) {
  const repos = data?.repos ?? [];
  const unreadable = data?.unreadable ?? 0;
  const row = (f) => h("tr", {},
    h("td", {}, h("span", { class: "mono" }, f.file), f.slower ? " " : null,
      f.slower ? h("span", { title: "The latest time is more than twice the 7-day median" }, statusPill("warning", "got slower")) : null),
    h("td", { class: "mono" }, secondsText(f.median)),
    h("td", { class: "mono" }, secondsText(f.latest)),
    h("td", {}, f.samples));
  return h("div", { class: "card span-all" }, h("h3", {}, "Slowest test files (7 days)"),
    repos.length ? repos.map((r) => h("div", {}, h("h4", { class: "mono" }, r.repo),
      table(["File", "Median", "Latest", "Runs"], r.files.map(row), { caption: r.repo, class: "compact" })))
      : h("p", { class: "muted" }, "No test times in the last 7 days. A test step keeps them when the tests write a JUnit, vitest or jest report."),
    unreadable > 0 ? h("p", { class: "muted" }, unreadable === 1 ? "1 report could not be read." : `${unreadable} reports could not be read.`) : null);
}

const dayOf = (iso) => String(iso ?? "").slice(0, 10);
const numText = (n) => (n === null || n === undefined ? "—" : String(n));

/** The result column of one proposal. */
function proposalResult(p) {
  if (p.result === "helped") return "helped";
  if (p.result === "not_helped") return "did not help";
  if (p.result === "no_data") return "no data";
  if (p.result === "not_built") return "not built";
  if (!p.effectiveAt) return p.kind === "rule" ? "waiting for the learned rule" : "waiting for the change";
  const until = new Date(Date.parse(p.effectiveAt) + 14 * 86_400_000).toISOString();
  return `measuring until ${dayOf(until)}`;
}

/** The send-back rounds (#1760): rounds per story run and Rework after delivery at the start and now, and the proposals for the top cause. */
export function roundsCard(data) {
  const row = (label, w, note) => h("tr", {},
    h("td", {}, label),
    h("td", { class: "mono" }, w ? numText(w.perStory) : "not measured yet"),
    h("td", { class: "mono" }, w ? numText(w.rework) : "—"),
    h("td", { class: "mono" }, w ? String(w.counted ?? 0) : "—"),
    h("td", { class: "muted" }, note ?? ""));
  const start = data?.start ?? null;
  const proposals = data?.proposals ?? [];
  return h("div", { class: "card" }, h("h3", {}, "Send-back rounds"),
    data?.status === "unavailable" ? h("p", { class: "muted" }, "Proposals unavailable (the data file cannot be read).") : null,
    table(["When", "Rounds per change", "Rework after delivery", "Runs counted", ""], [
      row(start ? `At the start (${dayOf(start.from)} – ${dayOf(start.to)})` : "At the start", start, ""),
      row("Now (last 14 days)", data?.now ?? null, data?.now?.incomplete || data?.now?.partial ? "not all runs are known" : ""),
    ], { caption: "Send-back rounds", class: "compact" }),
    h("p", { class: "muted" }, "Target: half the rounds of the start, and Rework after delivery not higher. A person checks this."),
    proposals.length ? table(["Cause", "Proposal", "Made", "Before", "After", "Result"], proposals.map((p) => h("tr", {},
      h("td", {}, p.label ?? p.cause),
      h("td", {}, p.kind === "rule" ? "Rule (learned review rules)" : p.story ? h("a", { href: p.story.url }, `Check change #${p.story.issue}`) : "Check change (not filed yet)"),
      h("td", { class: "mono" }, dayOf(p.at)),
      h("td", { class: "mono" }, numText(p.before?.perStory)),
      h("td", { class: "mono" }, p.after ? numText(p.after.perStory) : "—"),
      h("td", {}, proposalResult(p)))), { caption: "Proposals", class: "compact" })
      : h("p", { class: "muted" }, "No proposal yet. Each week the top cause of send-back rounds gets one."));
}

const NOTHING_LEFT_OUT = "Nothing is left out.";
const timeText = (ms) => (ms === null || ms === undefined ? "—" : durationText(ms));
const shareText = (v) => (v === null || v === undefined ? "—" : `${Math.round(v * 100)}%`);

/** One row of the delivery card: a repository over one window. Below 3 final deploys only "not enough data" is shown. */
function deliveryRow(repo, m, label) {
  const head = [h("td", { class: "mono" }, repo.repo), h("td", {}, label)];
  if (!m.enough) return h("tr", {}, head, h("td", { colspan: "4", class: "muted" }, `not enough data (${m.deploys} of 3 deploys)`));
  return h("tr", {}, head,
    h("td", { class: "mono" }, `${timeText(m.leadTime.medianMs)} · ${timeText(m.leadTime.p90Ms)} (${m.leadTime.count})`),
    h("td", { class: "mono" }, `${m.deployFrequency.perDay} (${m.deployFrequency.count})`),
    h("td", { class: "mono" }, `${shareText(m.changeFailureRate.value)} (${m.changeFailureRate.failed} of ${m.changeFailureRate.count})`),
    h("td", { class: "mono" }, `${timeText(m.timeToRestore.medianMs)} (${m.timeToRestore.count})`));
}

/**
 * The delivery measures (#1794) of each repository's production environment over 7 and 30 days. `week` and `month` are the answers of
 * GET /api/delivery-measures for days=7 and days=30.
 */
export function deliveryCard(week, month) {
  // the repositories of both windows: a window that timed out is not taken as "no repository"
  const windows = [["7 days", week], ["30 days", month]];
  const names = [...new Set(windows.flatMap(([, d]) => (d?.repos ?? []).map((r) => r.repo)))].sort((a, b) => a.localeCompare(b));
  const rows = names.flatMap((name) => windows.map(([label, d]) => {
    const r = d?.repos?.find((x) => x.repo === name);
    return r ? deliveryRow({ repo: name }, r.measures, label) : null;
  })).filter(Boolean);
  // each window keeps its own omissions, named with the window they belong to
  const notes = windows.flatMap(([label, d]) => [
    ...(d?.repos ?? []).filter((r) => r.leftOut && r.leftOut !== NOTHING_LEFT_OUT).map((r) => `${label}, ${r.repo}: ${r.leftOut}`),
    d?.leftOut && d.leftOut !== NOTHING_LEFT_OUT ? `${label}: ${d.leftOut}` : null,
  ]).filter(Boolean);
  return h("div", { class: "card span-all" }, h("h3", {}, "Delivery measures"),
    names.length
      ? table(["Repository", "Window", "Lead time (median · 90th)", "Deploys per day", "Change failure rate", "Time to restore"], rows, { caption: "Delivery measures", class: "compact" })
      : h("p", { class: "muted" }, "No repository has an environment marked production: true yet."),
    h("p", { class: "muted" }, notes.length ? notes.join(" ") : NOTHING_LEFT_OUT));
}

const part = (p) => p.then((value) => ({ value }), (error) => ({ error }));

/** The note in place of a part of the dashboard that could not be loaded. `what` is e.g. "evals". */
export const partNote = (what, error, onRetry) =>
  errorState(explainError(error, { what: `Could not load ${what}.`, safe: "The rest of the dashboard is shown." }), { onRetry });

export async function renderDashboard(main) {
  mount(main, overviewPage({ title: "Dashboard", sections: loadingState("Loading the dashboard…", { rows: 6, shape: "cards" }) }));
  const outcomes = outcomesSection({ load: api.outcomes, note: partNote });
  const parts = await Promise.all([api.stats(), api.info(), api.evals(), api.watchers(), api.runs(), api.clarity(), api.testTimes(), api.reliabilityRounds(), api.deliveryMeasures(7), api.deliveryMeasures(30)].map(part));
  const [ps, pinfo, pevals, pwatchers, pruns, pclarity, ptimes, prounds, pweek, pmonth] = parts;
  const retry = () => renderDashboard(main);
  const note = (p, what) => (p.error ? partNote(what, p.error, retry) : null);
  const s = ps.value;
  const info = pinfo.value;
  const evals = pevals.value ?? [];
  const runs = pruns.value ?? [];
  const clarity = pclarity.value ?? null;
  const { yours, rest } = waitingGroups(pwatchers.value ?? []);
  const group = ({ w, records }) => h("div", { class: "hold-group" },
    h("div", { class: "muted text-sm" }, h("b", { class: "mono" }, w.id), ` · ${w.github_repo}${w.source === "issues" ? ` · label ${w.label}` : ""}`),
    nextList(records));
  const t = s?.totals;
  const budget = info?.dailyBudget;
  const statsNote = note(ps, "the statistics");
  mount(main, overviewPage({
    title: "Dashboard",
    actions: [h("span", { class: "muted" }, "last 30 days"), h("span", { class: "spacer" }), staleNote(Date.now())],
    summary: h("div", { class: "tiles" },
      tile("Spent today", info ? usd(info.spentToday) : "—", info ? (info.costLimits === false ? "estimate at API prices · no limits enforced" : budget ? `of ${usd(budget)} daily budget` : "no daily budget set") : null),
      tile("Spent (30 days)", t ? usd(t.costUsd) : "—", t ? `${t.runs} runs` : null),
      tile("Success rate", t ? pct(t.succeeded, t.runs) : "—", t ? `${t.succeeded} succeeded · ${t.failed} failed` : null),
      tile("Needs a human", pruns.error ? "—" : String(needsYou(runs).length), h("a", { href: "#/runs" }, "see Needs you on the Runs page"))),
    sections: [
    note(pinfo, "today's spending"),
    note(pruns, "the runs"),
    pclarity.error ? partNote("your turn in numbers", pclarity.error, retry) : clarity ? clarityCard(clarity) : null,
    yours.length || rest.length || pwatchers.error ? h("div", { class: "card" }, h("h3", {}, "Waiting — what happens next"),
      note(pwatchers, "the watchers"),
      yours.map(group),
      yours.length && rest.length ? h("div", { class: "hold-rest" }, rest.map(group)) : rest.map(group)) : null,
    s ? unreportedNote(s.unreported) : null,
    s ? h("div", { class: "card" }, h("h3", {}, "Cost per day"), costChart(s.byDay), costTable(s.byDay)) : statsNote,
    outcomes.el,
    pweek.error ? partNote("the 7-day delivery measures", pweek.error, retry) : null,
    pmonth.error ? partNote("the 30-day delivery measures", pmonth.error, retry) : null,
    deliveryCard(pweek.value, pmonth.value),
    // only an admin may see it: for anybody else the call answers 403 and the card is left out
    prounds.error ? (prounds.error.status === 403 ? null : partNote("the send-back rounds", prounds.error, retry)) : roundsCard(prounds.value),
    h("div", { class: "dash-grid" },
      s ? h("div", { class: "card" }, h("h3", {}, "By flow"),
        s.byFlow.length ? table(["Flow", "Runs", "Success", "Avg time", "Cost"], s.byFlow.map((f) => h("tr", {},
          h("td", {}, h("a", { href: `#/flows/${encodeURIComponent(f.flow)}` }, f.flow)),
          h("td", {}, f.runs), h("td", {}, rateBar(f.succeeded, f.runs)),
          h("td", { class: "mono" }, `${f.avgMinutes}m`), h("td", { class: "mono" }, usd(f.costUsd)))), { caption: "By flow", class: "compact" }) : h("p", { class: "muted" }, "No runs yet.")) : null,
      s ? byRepoCard(s.byRepo) : null,
      s ? byUserCard(s.byUser ?? []) : null,
      s ? byAccountCard(s.byAccount) : null,
      s ? h("div", { class: "card" }, h("h3", {}, "Where runs fail"),
        s.failingSteps.length ? table(["Step", "Failures", "Runs"], s.failingSteps.map((f) => h("tr", {}, h("td", { class: "mono" }, f.step), h("td", {}, f.failures), h("td", {}, f.runs))),
          { caption: "Where runs fail", class: "compact" }) : h("p", { class: "muted" }, "Nothing failed. 🎉")) : null,
      ptimes.error ? partNote("the test times", ptimes.error, retry) : testTimesCard(ptimes.value),
      h("div", { class: "card span-all" }, h("h3", {}, "Evaluations"),
        pevals.error ? partNote("evals", pevals.error, retry) : evals.length ? table(["Suite", "When", "Variant", "Runs", "Pass", "Quality", "Skills", "Controls", "Avg cost", "Avg tokens", "Avg time", "Fix loops"],
          evals.flatMap((e) => e.summary.map((v, i) => h("tr", {},
            h("td", {}, i === 0 ? h("b", {}, e.suite) : ""), h("td", { class: "muted" }, i === 0 ? new Date(e.startedAt).toLocaleString() : ""),
            h("td", { class: "mono" }, v.variant), h("td", {}, v.runs), h("td", {}, rateBar(Math.round(v.passRate * v.runs), v.runs)),
            h("td", { class: "mono" }, pct(Math.round((v.qualityRate ?? v.passRate) * v.runs), v.runs)),
            h("td", { class: "mono" }, v.skills ? `selection ${pct(v.skills.selectionRate, 1)} · context ${pct(v.skills.contextRate, 1)} · activation ${pct(v.skills.activationRate, 1)}` : "—"),
            h("td", { class: "mono" }, v.controls ? `ok ${pct(v.controls.okRate, 1)} · policy ${pct(v.controls.policyConformanceRate, 1)} · evidence ${pct(v.controls.evidenceCompletenessRate, 1)}` : "—"),
            h("td", { class: "mono" }, usd(v.avgCostUsd, 3)), h("td", { class: "mono" }, v.avgTokens ? `${Math.round(v.avgTokens / 1000)}k` : "—"), h("td", { class: "mono" }, `${v.avgMinutes}m`), h("td", {}, v.avgFixLoops)))),
          { caption: "Evaluations", class: "compact" })
          : h("p", { class: "muted" }, "No evaluations yet. Run: ", h("code", {}, "scf eval evals/example.yaml"))),
      s ? h("div", { class: "card" }, h("h3", {}, "Most loops (fix cycles)"),
        s.loops.length ? table(["Step", "Extra visits"], s.loops.map((l) => h("tr", {}, h("td", { class: "mono" }, l.step), h("td", {}, l.extraVisits))),
          { caption: "Most loops", class: "compact" }) : h("p", { class: "muted" }, "No retries yet.")) : null),
    ],
  }));
  await outcomes.ready;
}
