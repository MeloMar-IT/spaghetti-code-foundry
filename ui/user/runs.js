// My runs and the run page of a user. The server decides what a user sees and may do; these pages draw its cut-down
// answers and show its sentences when it refuses. Relative imports, so a test can load them.
import { api } from "../api.js";
import { errorText } from "../auth.js";
import { h, modal, mount, showUnexpected, toast } from "../dom.js";
import { createLayoutChange } from "../layout-change.js";
import { portfolio } from "../layout-portfolio.js";
import { currentLayout } from "../layout-shell.js";
import { answerable, createRunHeader, firstLine, runActions, workText } from "../run-header.js";
import { filterBar, filterEmpty, defaultGo, sameRepo } from "../filters.js";
import { pageViews } from "../views.js";
import { createLog } from "../run-output.js";
import { evidenceRecordSection } from "../run-evidence.js";
import { contextSourcesSection } from "../run-sources.js";
import { testTimesSection } from "../run-test-times.js";
import { securityGateSection } from "../run-security-gate.js";
import { securityReportSection } from "../run-security-report.js";
import { skillsCard } from "../run-skills.js";
import { dialogOpen, keepScroll, poller } from "../live.js";
import { decisionDialog } from "../run-dialogs.js";
import { noRuns, part, partNote, runLoadKind, runLoadState, runStream, runsLiveStates } from "../run-states.js";
import { createRequestBox } from "../request-box.js";
import { changesPanel, createTabs, deployedSection, detailsPanel, evidencePanel, progressPanel, showFailedOnce, withQuestions } from "../run-tabs.js";
import { createTimeline } from "../run-timeline.js";
import { CAP_NOTE, MATCH_NOTE, RUNS_CAP, askRuns, diffView, statusAnnouncer } from "../runs.js";
import { archivedSections, listRow, myRunsEntries, readDensity, renderSections, runSections, sectionOf, writeDensity } from "../runs-list.js";
import { bulkArchive, bulkBar, bulkText, noMatch, runsBar } from "../runs-bar.js";
import { inGroup } from "../today.js";
import { canonRepos, countText, emptyFilter, filterHash, filterOf, isActive, isServerActive, jobMatches, serverKey } from "../runs-filter.js";

export { NO_RUNS, NOT_FOUND } from "../run-states.js";
export { NO_STEPS } from "../run-tabs.js";
export const NO_CHANGES = "No changes yet.";
const REFRESH_MS = 30_000;
export const NO_ANSWER = "Write your answer first.";
export const ANSWER_SENT = "Answer sent — continuing";
const NOT_CANCELLED = "The run could not be cancelled. It may have just finished.";

// The header of the run page lives in ui/run-header.js; the admin page shares it.
export { firstLine, workText, runActions };
// The Approve and Reject dialog lives in ui/run-dialogs.js: the administrator's run page uses it too.
export { decisionDialog };

export { myRunsEntries };

/** One card of the list (the shared row of ui/runs-list.js): a link to the run, its status, what happens next, and Remove for a queued run. */
export const runCard = (entry, onRemove) => listRow(entry, { onRemove });

/** A yes/no dialog. Resolves true for the yes button, false for the other, Close, Escape or the backdrop. */
export async function confirmDialog(title, text, yes = "Yes", no = "No") {
  const answer = await modal(title, (close) => h("div", { class: "run-dialog" },
    h("p", { class: "flush" }, text),
    h("div", { class: "row" },
      h("button", { type: "button", class: "danger", onClick: () => close(true) }, yes),
      h("button", { type: "button", onClick: () => close(false) }, no))));
  return answer === true;
}

// ── My runs ──

/**
 * The My runs page; refreshes every 30 seconds through the poller and never rejects. Returns a cleanup.
 * `filter` is the full filter of the address (see ../runs-filter.js); without it the filter is built from `query`. The owner
 * is never used. `go` writes a changed address. `alive` tells whether the page is still the one on screen: nothing is
 * asked or drawn after it says no.
 */
export async function renderMyRuns(main, { a = api, ask = confirmDialog, readOnly = false, query = {}, filter: start, go = defaultGo, alive = () => true, views = pageViews("runs"), store } = {}) {
  let density = readDensity(store);
  let rev = 0; // counts filter changes
  let gen = 0; // every request takes a number; the answer or failure of an older one is dropped
  let data = null;
  let asking = false; // the Remove dialog remembers its button: the list is not drawn again until it is closed
  let live;
  // A user never filters by owner.
  let filter = { ...emptyFilter(), ...(start ?? filterOf(query)), owner: "" };
  const atlas = currentLayout() === "atlas" ? portfolio({ a }) : null;
  const alertEl = h("p", { class: "status bad", role: "alert" });
  const list = h("div");
  const sections = h("div", { class: "run-sections" });
  const slot = () => ({ el: h("div"), key: null });
  const slots = { filter: slot(), queue: slot(), cap: slot(), empty: slot() };
  const patch = (s, key, make) => {
    if (s.key === key) return;
    s.key = key;
    mount(s.el, make());
  };
  let closed = false;
  const gone = () => closed || !alive();
  const refresh = () => live.refresh();
  mount(main, atlas, h("div", { class: "toolbar" }, h("h1", {}, "My runs"), h("span", { class: "spacer" }), h("a", { class: "btn", href: "#/start" }, "Start work")), alertEl, list);
  const states = runsLiveStates({ body: list, label: "Loading your runs", rows: 4, shape: "cards", what: "Could not load your runs.", denied: "You are not allowed to see your runs.", retry: refresh, focus: "my-runs" });

  const bar = runsBar({ admin: false, density, onChange: (next) => setFilters(next), onDensity: (d) => { density = d; writeDensity(d, store); render(); } });
  // The address and the bar follow at once; a change of what the server is asked loads again, any other only redraws.
  const setFilters = (next) => {
    if (gone()) return;
    const n = { ...emptyFilter(), ...next, owner: "" };
    if (JSON.stringify(n) === JSON.stringify(filter)) return;
    const reload = serverKey(n) !== serverKey(filter);
    if ((n.view === "archived") !== (filter.view === "archived")) selected.clear();
    filter = n;
    rev++; // part of the poller's data: an answer to a changed filter is always drawn, even when it equals the old one
    go(filterHash(filter));
    bar.sync(filter);
    if (reload) {
      gen++;
      render(); // the boxes and the bar follow the cleared selection at once
      live.refresh();
    } else render();
  };
  const clear = () => setFilters(emptyFilter());
  // The selection: ids of runs ticked in Failed, Completed or Archived. `busy` covers the whole batch, the question included.
  const selected = new Set();
  let busy = false;
  let archivedShown = false;
  const select = {
    has: (id) => selected.has(id),
    toggle: (id, on) => {
      if (on) selected.add(id);
      else selected.delete(id);
      bulk.show(selected.size, archivedShown, busy);
    },
  };
  const bulk = bulkBar({
    onAct: () => act(),
    onClear: () => { selected.clear(); render(); },
    home: () => {
      const toggle = sections.hidden ? null : [...sections.querySelectorAll("button")].find((b) => b.classList.contains("run-section-toggle"));
      if (toggle) return toggle;
      const heading = main.querySelector("h1");
      heading?.setAttribute("tabindex", "-1");
      return heading;
    },
  });
  async function act() {
    if (busy || !selected.size || gone()) return;
    busy = true;
    const ids = [...selected]; // the snapshot, before the question
    const unarchive = archivedShown;
    bulk.show(selected.size, archivedShown, busy);
    let result = null;
    try {
      result = await bulkArchive(ids, {
        unarchive, a, gone: () => closed,
        ask: async (...x) => { asking = true; try { return await ask(...x); } finally { asking = false; } },
      });
    } finally {
      busy = false;
    }
    if (closed) return;
    if (!result) return render(); // the bar leaves its busy state; an answer that came during the question is drawn
    selected.clear();
    toast(bulkText(result, unarchive), result.refused.length ? "error" : "info");
    render();
    gen++; // an answer asked before the batch still shows the runs
    await refresh();
  }
  const render = () => {
    if (gone() || asking || !data) return;
    const { runs, queue } = data;
    // The list describes the data on screen (also after a failed reload); the bar and the address show the current filter.
    // The view of the data counts for Archived: unarchived data is never drawn as Archived while the reload is out.
    const same = (data.filter.view === "archived") === (filter.view === "archived");
    const f = { ...data.filter, needs: filter.needs, view: same ? filter.view : data.filter.view };
    const arch = f.view === "archived";
    if (arch !== archivedShown) { selected.clear(); archivedShown = arch; }
    const browserRepo = Boolean(f.repo) && !data.canon.length; // the server does not know this repository: filter here
    const now = Date.now();
    const keep = (e) => {
      if (browserRepo && !sameRepo(e.run?.vars?.github_repo ?? e.job?.githubRepo, f.repo)) return false;
      if (!e.run && !jobMatches(e.job, f, { now })) return false;
      if (f.needs && sectionOf(e) !== "needs") return false;
      if (f.group && !inGroup(f.group, e, now)) return false;
      if (arch) return true;
      return !f.view || sectionOf(e) === f.view;
    };
    // Saved views store the repository only.
    const vf = f.repo ? { repo: f.repo } : {};
    const vp = views?.parts(vf, { redraw: () => { slots.empty.key = slots.queue.key = null; render(); } }) ?? {};
    const secs = vp.stale ? [] : arch ? archivedSections(runs, keep) : runSections(runs, queue.ok ? queue.value?.pending : [], keep);
    const found = secs.length > 0;
    const note = Array.isArray(runs) && runs.length >= RUNS_CAP ? (browserRepo ? CAP_NOTE : isServerActive(f) ? MATCH_NOTE : null) : null;
    // The page is drawn once; each part below changes only when its own content does, so the list keeps its nodes and the focus.
    if (sections.parentNode !== list) mount(list, states.alert, bar.el, slots.filter.el, slots.queue.el, bulk.el, sections, slots.cap.el, slots.empty.el, states.note);
    const values = (key) => (data.values.ok && Array.isArray(data.values.value?.[key]) ? data.values.value[key] : []);
    bar.setValues({ repos: values("repos"), flows: values("flows") });
    bar.sync(filter);
    bar.say(isActive(f) && !vp.stale ? countText(secs.reduce((n, sec) => n + sec.entries.length, 0)) : "");
    // The bar holds the filters; this part keeps the saved views, "Save view" and the context offer.
    mount(slots.filter.el, filterBar({}, { onClear: clear, row: vp.row, onSave: vp.onSave }));
    patch(slots.queue, JSON.stringify(queue.ok ? 1 : queue), () => (queue.ok ? null : partNote("the queue", queue, { onRetry: refresh, focus: "queue-retry", safe: "Your runs are shown. Queued runs may be missing." })));
    patch(slots.cap, JSON.stringify([found, note]), () => (found && note ? h("p", { class: "muted" }, note) : null));
    patch(slots.empty, JSON.stringify([f, vp.stale, found, note, queue.ok]), () => (vp.stale ? filterEmpty("runs", vf, { onClear: clear, onDelete: vp.onDelete })
      : found ? null : isActive(f) ? noMatch({ onClear: clear, note }) : noRuns({ character: queue.ok })));
    sections.hidden = !found;
    const can = new Set(renderSections(sections, secs, { onRemove: readOnly ? null : remove, select: readOnly ? null : select, density }));
    for (const id of [...selected]) if (!can.has(id)) selected.delete(id); // a run that is no longer in a selectable section
    bulk.show(readOnly ? 0 : selected.size, archivedShown, busy);
  };
  async function remove(job) {
    alertEl.textContent = "";
    asking = true;
    let yes;
    try { yes = await ask("Remove this run", "Remove this run? It leaves the queue and does not start.", "Remove the run", "Keep it"); } finally { asking = false; }
    if (closed) return;
    if (!yes) return render(); // an answer that came while the dialog was open is drawn by the poller
    try {
      const r = await a.cancelRun(job.runId);
      if (closed) return;
      if (r?.cancelled === false) alertEl.textContent = NOT_CANCELLED;
      else toast("Removed");
    } catch (e) {
      if (closed) return;
      alertEl.textContent = errorText(e);
      return render();
    }
    gen++; // an answer asked before the cancel still shows the job
    await refresh();
  }

  live = poller({
    load: async () => {
      if (gone()) return undefined;
      const mine = ++gen;
      const f = filter;
      const at = rev;
      const runsOf = (names) => askRuns((q) => (Object.keys(q).length ? a.runs(q) : a.runs()), f, names);
      const values = part(Promise.resolve().then(() => a.runFilters())); // a missing function becomes a failed part
      const queue = part(a.queue());
      try {
        let runs;
        let canon = [];
        if (f.repo) {
          const v = await values;
          if (mine !== gen || gone()) return undefined;
          canon = v.ok ? canonRepos(f.repo, v.value?.repos) : [];
          runs = await runsOf(canon);
        } else runs = await runsOf([]); // a.runs is called at once, before any await
        const [v, q] = await Promise.all([values, queue]);
        return mine === gen && !gone() ? { filter: f, rev: at, runs, queue: q, values: v, canon } : undefined;
      } catch (e) {
        if (mine === gen && !gone()) throw e;
        return undefined;
      }
    },
    draw: (next) => { if (gone()) return; data = next; keepScroll(list, render); },
    every: REFRESH_MS,
    onState: states.onState,
    hold: () => asking || dialogOpen(),
  });
  await live.ready;
  return () => {
    closed = true;
    gen++;
    bar.stop();
    live.stop();
  };
}

// ── The run page ──

/** A step as the user page draws it: no output, never a model name. */
const plain = (s) => ({ id: s.id, visit: s.visit, ok: s.ok, durationMs: s.durationMs, slotWaitMs: s.slotWaitMs, error: s.error, startedAt: s.startedAt, parent: s.parent, type: s.type === "claude" ? "agent" : s.type });

/** The run page. Returns a cleanup that stops the stream and the timer. */
export function renderMyRun(main, runId, { a = api, ask = confirmDialog, decide = decisionDialog, go = (hash) => { location.hash = hash; }, readOnly = false, onName = null, tab } = {}) {
  let summary = null;
  let job = null;
  let runError = null;
  let queueError = null;
  let starting = false; // the queue lists the run as active: it has no record yet, the stream sends it
  let gone = false;
  let busy = false;
  let acting = false;
  let dialogOpen = false;
  let drawn = null; // the summary the tabs last saw
  let runSeq = 0;
  let queueSeq = 0;

  const head = h("div");
  // The header is built once; its buttons carry aria-disabled, not disabled, so a button keeps the focus while a call is out.
  const header = createRunHeader({ admin: false, onAction: readOnly ? null : onAction, onMark: readOnly ? null : async (cid, mark, rev) => { const r = await a.markCheck(runId, cid, mark, rev); refresh().catch(showUnexpected); return r; }, onSendBack: readOnly ? null : async (note) => { await a.rejectRun(runId, note); refresh().catch(showUnexpected); }, onAddCheck: readOnly ? null : async (t, e, rev) => { const r = await a.addCheck(runId, t, e, rev); refresh().catch(showUnexpected); return r; }, onFailedStep: (i) => { tabs.show("steps", { byUser: true }); timeline.open(i); }, onTitle: onName, backLabel: "Back to My runs" });
  const taskBox = h("div");
  const layout = currentLayout();
  const picture = layout && !tab ? createLayoutChange(layout, { parts: header.parts, showDetails: () => tabs.show("details", { byUser: true }), a }) : null;
  let mode = null; // what `head` holds: "state" (loading, not found, error) or "header"
  let stateKey = null; // the state drawn in `head`: an unchanged one is not drawn again
  const alertEl = h("p", { class: "status bad", role: "alert" });
  const log = createLog();
  const status = statusAnnouncer();
  const tabsBox = h("div");

  const setAlert = (text) => { alertEl.textContent = text; };

  // The answer form is built once and lives outside `head`, so a redraw keeps the text, the caret and the focus.
  let sending = false;
  let expectAnswers = 0;
  const answerInput = h("textarea", { name: "answer", rows: 4, "data-focus": "answer-text" });
  const answerErr = h("p", { class: "status bad flush", role: "alert" });
  const answerBtn = h("button", { type: "submit", class: "primary" }, "Send answer");
  const answerForm = h("form", { class: "run-answer", onSubmit: sendAnswer },
    h("label", { class: "field" }, h("span", {}, "Your answer"), answerInput),
    answerErr,
    h("div", { class: "row" }, answerBtn));
  answerInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault?.();
      sendAnswer().catch(showUnexpected);
    }
  });
  const givenBox = h("div");
  const answerBox = h("div", {}, givenBox, answerForm);
  answerForm.hidden = true;
  const timeline = createTimeline({ runId, admin: false, a });
  const evidence = evidencePanel({ gate: securityGateSection({ load: () => a.securityGate(runId), accept: (f, c, r) => a.acceptSecurityFinding(runId, f, c, r) }), report: securityReportSection({ load: () => a.securityReport(runId) }), record: evidenceRecordSection({ load: () => a.evidence(runId), admin: false, runId }), sources: contextSourcesSection({ load: () => a.context(runId), admin: false, runId }), tests: testTimesSection({ load: () => a.runTestTimes(runId) }), deployed: deployedSection({ load: () => a.runEnvironments(runId) }) });
  const tabs = createTabs([
    { id: "progress", label: "Progress", aliases: ["overview"], ...progressPanel({ admin: false, extra: answerBox, request: createRequestBox({ a, runId, readOnly }) }) },
    { id: "diff", label: "What changed", aliases: ["changes"], ...changesPanel({ view: diffView, none: NO_CHANGES, load: () => a.diff(runId) }) },
    {
      id: "details", label: "Details", aliases: ["steps", "evidence", "skills", "log"],
      ...detailsPanel({
        steps: { el: timeline.el, update: (s) => timeline.update({ ...s, history: (s.history ?? []).map(plain) }) },
        evidence,
        skills: (s) => skillsCard(s.skillView, { repo: s.vars?.github_repo, heading: false }),
        log,
      }),
    },
  ], { initial: "overview" });
  // A tab named in the address counts as the reader's choice: a failed run then stays on it.
  if (tab) tabs.show(tab, { byUser: true });
  mount(tabsBox, tabs.el);
  // The stream is made here, started below. A closed stream asks the server: a refusal or a missing run ends the view.
  const stream = runStream({
    open: () => a.events(runId),
    on: {
      update: (e) => {
        let s;
        try {
          s = JSON.parse(e.data).summary;
        } catch {
          return;
        }
        if (!s || typeof s !== "object") return;
        s = withQuestions(s);
        if (staleAfterSend(s)) return;
        runSeq++;
        summary = s;
        runError = null;
        draw();
        if (job !== null) refresh().catch(showUnexpected);
      },
      log: (e) => {
        let line;
        try {
          line = JSON.parse(e.data).line;
        } catch {
          return;
        }
        log.add(String(line ?? ""));
      },
    },
    onLost: () => refresh(),
    onReopen: () => log.clear(),
  });
  mount(main, picture?.el ?? null, head, stream.el, alertEl, status.el, tabsBox);

  /** A summary older than an answer sent here: it asks questions with fewer answers than the run now has (answers only grow). */
  const staleAfterSend = (s) => expectAnswers > 0 && !!s?.questions && (Array.isArray(s.answers) ? s.answers.length : 0) < expectAnswers;


  function draw() {
    if (dialogOpen) return;
    status.say(summary ?? (job ? { next: job.next } : null));
    drawHead();
    if (summary) picture?.update(summary, job);
    drawAnswer();
    if (summary && summary !== drawn) {
      const prev = drawn;
      drawn = summary;
      showFailedOnce(tabs, summary, prev);
      tabs.update(summary, prev);
    }
  }

  function drawAnswer() {
    const s = summary;
    const given = Array.isArray(s?.answers) ? s.answers : [];
    mount(givenBox, given.length
      ? h("section", { class: "card run-answers", "aria-label": "Answers given" }, h("h2", {}, "Answers given"), h("ol", {}, given.map((x) => h("li", {}, String(x?.text ?? "")))))
      : null);
    const show = !readOnly && answerable(s, job);
    if (answerForm.hidden === !show) return;
    answerForm.hidden = !show;
    if (!show) answerErr.textContent = "";
  }

  async function sendAnswer(e) {
    e?.preventDefault?.();
    if (readOnly || sending) return;
    const text = answerInput.value.trim();
    if (!text) { answerErr.textContent = NO_ANSWER; return; }
    sending = true;
    // Counted before the call: a stream update can bring the stored answer while the POST is still out.
    const had = Array.isArray(summary?.answers) ? summary.answers.length : 0;
    answerBtn.disabled = true;
    answerErr.textContent = "";
    try {
      await a.answerRun(runId, text);
    } catch (ex) {
      if (!gone) answerErr.textContent = errorText(ex);
      sending = false;
      answerBtn.disabled = false;
      return;
    }
    sending = false;
    answerBtn.disabled = false;
    if (gone) return;
    answerInput.value = "";
    // The form goes away at once; an older summary must not bring it back before the run has moved on.
    expectAnswers = Math.max(expectAnswers, had + 1);
    if (summary) summary = { ...summary, canAnswer: undefined };
    toast(ANSWER_SENT);
    draw();
    await refresh();
  }

  function drawHead() {
    const hasTabs = !!summary;
    tabsBox.hidden = !hasTabs;
    if (!summary && !job) {
      // The error to show: none while nothing failed; a 404 of the run alone is "not found"; else the queue's failure comes first.
      const starts = starting && runError?.status === 404; // no record yet: keep the skeleton until the stream sends the summary
      const err = starts ? null : runError?.status === 403 || (runError?.status === 404 && !queueError) ? runError : queueError || runError;
      mode = "state";
      stream.el.hidden = true;
      const key = `${runLoadKind(err)}|${err?.message ?? ""}`;
      if (key !== stateKey) {
        stateKey = key;
        mount(head, runLoadState(err, { back: { href: "#/runs", label: "My runs", focus: "my-runs" }, onRetry: refresh }));
      }
      return;
    }
    stateKey = null;
    stream.el.hidden = false;
    // `head` is mounted again only when it changes from one mode to the other, so the header nodes stay in the page.
    if (mode !== "header") {
      mode = "header";
      mount(head, header.el, taskBox);
    }
    header.update(summary, { job, busy });
    // With a run, the task and the questions are in the Overview tab; a queued job has only its task.
    mount(taskBox, summary || !job.task?.trim() ? null : h("div", { class: "card mb-16" }, h("p", { class: "flush pre-wrap" }, job.task)));
  }

  async function refresh() {
    const mineRun = ++runSeq;
    const mineQueue = ++queueSeq;
    const [runP, queueP] = await Promise.allSettled([a.run(runId), a.queue()]);
    if (gone) return;
    let lostRun = false;
    let denied = false;
    if (mineRun === runSeq) {
      // An admin's summary has no questions: fill them in before the check for an older answer.
      const got = runP.status === "fulfilled" ? withQuestions(runP.value) : null;
      if (got && staleAfterSend(got)) {
        // older than the answer just sent: keep what we have
      } else if (got) {
        summary = got;
        runError = null;
      } else {
        runError = runP.reason;
        const status = Number(runError?.status) || 0;
        // A refusal is the answer: the run is not shown any more (a 404 only when the stream was lost, as a queued run has no record).
        if (status === 403) { summary = null; job = null; denied = true; }
        else if (status === 404 && stream.down()) lostRun = true;
      }
    }
    if (mineQueue === queueSeq) {
      if (queueP.status === "fulfilled") {
        job = (queueP.value?.pending ?? []).find((p) => p.runId === runId) ?? null;
        starting = (queueP.value?.active ?? []).some((p) => p?.runId === runId);
        queueError = null;
      } else {
        queueError = queueP.reason;
      }
    }
    if (denied && mineRun === runSeq) { summary = null; job = null; }
    else if (lostRun && !job && !queueError && !starting) summary = null;
    draw();
  }

  async function withDialog(fn) {
    dialogOpen = true;
    try {
      return await fn();
    } finally {
      dialogOpen = false;
      draw();
    }
  }

  async function onAction(kind) {
    if (readOnly || busy || acting) return;
    acting = true;
    setAlert("");
    try {
      if (kind === "approve" || kind === "reject") {
        const sent = await withDialog(() => decide(kind, (note) => (kind === "approve" ? a.approveRun(runId, note) : a.rejectRun(runId, note))));
        if (sent) toast(kind === "approve" ? "Approved — continuing" : "Rejected");
      } else if (kind === "retry") {
        busy = true;
        draw();
        try {
          await a.resumeRun(runId);
          toast("Retrying");
        } catch (e) {
          setAlert(errorText(e));
        }
      } else {
        const yes = await withDialog(() => ask("Stop this change", job ? "Stop this change? It leaves the queue and does not start." : "Stop this change? You can retry it later.", "Stop the change", "Keep it"));
        if (!yes) return;
        busy = true;
        draw();
        try {
          const r = await a.cancelRun(runId);
          if (r?.cancelled === false) setAlert(NOT_CANCELLED);
          else toast("Stopped");
        } catch (e) {
          setAlert(errorText(e));
        }
        if (!summary && !alertEl.textContent) return go("#/runs");
      }
      await refresh();
    } finally {
      acting = false;
      busy = false;
      if (!gone) draw();
    }
  }

  draw();
  stream.start();
  refresh().catch(showUnexpected);
  const timer = setInterval(() => { if (job) refresh().catch(showUnexpected); }, REFRESH_MS);
  // The times in the header move on even when the stream sends only pings.
  const clock = setInterval(() => { if (mode === "header" && !dialogOpen) header.update(summary, { job, busy }); }, 60_000);
  return () => {
    gone = true;
    clearInterval(timer);
    clearInterval(clock);
    stream.close();
  };
}
