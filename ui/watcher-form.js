import { api } from "./api.js";
import { fieldFor, h, modal, showError } from "./dom.js";
import { mergeVars, splitVars, varFields } from "./var-fields.js";

import { check, f, hasChild, input, optionsBody, watcherOptions } from "./watcher-options.js";
import { DEFAULT_PRESET, quickSetup, SETUP_PRESETS, setupSettings } from "./watcher-setup.js";
import { previewView, problemLine } from "./watcher-preview.js";
import { reasonField } from "./setting-backups.js";

const SOURCES = {
  issues: "GitHub issues with a label → run a flow (default issue-gitflow)",
  schedule: "On a schedule → run a flow (default release-daily)",
  "pr-review": "Pull requests that people open → review each one (default pr-review)",
};
// No shipped flow for these any more; still shown for a watcher that already uses them.
const OLD_SOURCES = {
  "pr-feedback": "Review comments on Foundry PRs → your flow",
  "ci-failures": "CI red on the default branch → your flow",
};
const DEFAULT_FLOWS = { issues: "issue-gitflow", schedule: "release-daily", "pr-review": "pr-review" };
const CHORES = [
  ["Dependencies", "Update dependencies that have known security vulnerabilities (npm audit / pip-audit / cargo audit etc.) to the smallest fixed version. Do not do major upgrades."],
  ["Flaky tests", "Run the test suite 3 times. If any test fails only sometimes, find why it is flaky and make it deterministic. Do not delete or skip tests."],
  ["Test coverage", "Find the most important untested code path (business logic, not trivial getters) and add focused tests for it."],
  ["Docs", "Check that README and docs match the code (commands, options, examples). Fix anything outdated."],
  ["Lint / TODOs", "Run the linter and fix the warnings that are safe to fix. Resolve TODO/FIXME comments that are quick and clearly specified."],
];

/** Parses "name=value" lines. Returns { vars } or { error: 'vars: "x" should be name=value' }. */
export function parseVars(text) {
  const vars = {};
  for (const line of String(text ?? "").split("\n").map((l) => l.trim()).filter(Boolean)) {
    const i = line.indexOf("=");
    if (i < 1) return { error: `vars: "${line}" should be name=value` };
    vars[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return { vars };
}

/** { available: repos that can have a watcher, unavailable: [{ repo, reason }] }, each sorted by address. */
export function repoChoices(repos) {
  const byUrl = (a, b) => String(a.url).localeCompare(String(b.url));
  const sorted = [...repos].sort(byUrl);
  return {
    available: sorted.filter((r) => !r.watcherProblem),
    unavailable: sorted.filter((r) => r.watcherProblem).map((repo) => ({ repo, reason: repo.watcherProblem })),
  };
}

/**
 * The request body from the raw form values. `editing`: no id, and a cleared option is null (the API removes it);
 * else it is left out.
 */
/**
 * "Max new runs per check": empty means 1; whole digits are a number; any other text is sent as it is, so the server
 * (the one validator, src/repos/watcher-settings.ts) refuses it with a message and the field is marked.
 */
export function maxValue(x) {
  const t = String(x ?? "").trim();
  if (!t) return 1;
  return /^\d+$/.test(t) ? Number(t) : t;
}

/**
 * "Reviews per day": empty means no limit (null clears it on an edit); whole digits are a number; any other text is
 * sent as it is, so the server refuses it with a message and the field is marked.
 */
export function reviewsValue(x, clear) {
  const t = String(x ?? "").trim();
  if (!t) return clear;
  return /^\d+$/.test(t) ? Number(t) : t;
}

export function repoWatcherBody(v, editing) {
  const clear = editing ? null : undefined;
  const text = (x) => String(x ?? "").trim();
  const opt = (on, x) => (on && text(x) ? text(x) : clear);
  const body = {
    ...(editing ? {} : { id: text(v.id) }),
    source: v.source,
    flow: text(v.flow),
    label: text(v.label),
    every: text(v.every),
    max_per_tick: maxValue(v.max),
    enabled: !!v.enabled,
    vars: v.vars ?? {},
    exclude_labels: text(v.exclude).split(",").map((x) => x.trim()).filter(Boolean),
    task: opt(v.source === "schedule", v.task),
    at: opt(v.source === "schedule", v.at),
    timezone: opt(v.source === "schedule", v.timezone),
    release_build: v.source === "schedule" ? !!v.releaseBuild : clear,
    branch: opt(v.source === "ci-failures", v.branch),
    max_reviews_per_day: v.source === "pr-review" ? reviewsValue(v.reviews, clear) : clear,
  };
  Object.assign(body, optionsBody(v.options, v.source, editing));
  for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
  return body;
}

// Sentences about the watcher id: the dialog's own, a config path ending in "id", and the duplicate messages.
const ID_PAIRS = [[/the id "/, "id"], [/^id:/, "id"], [/"watchers"[\s\S]*"id"/, "id"], [/the watcher id/, "id"], [/a watcher .* already exists/, "id"]];

/** Runs `send` once at a time: the button and the dialog's close stay off while it runs. `mark(message)` shows an error ("" clears it). */
function guarded(state, button, send, close, mark) {
  return async () => {
    if (state.busy) return;
    state.busy = true;
    button.disabled = true;
    mark("");
    try {
      await send();
    } catch (e) {
      state.busy = false;
      button.disabled = false;
      mark(e instanceof TypeError ? "Could not reach the server." : e.message);
      return;
    }
    state.busy = false;
    close(true);
  };
}

/**
 * Add (existing = null) or edit a watcher of a repository. Resolves true when saved, and also when a save was late
 * (it may have been saved), so the caller reads the watchers again.
 */
export function repoWatcherDialog({ repos, flows, existing }) {
  const w = existing ?? { id: "", source: "issues", flow: "issue-gitflow", label: "claude-factory", every: "5m", max_per_tick: 1, enabled: true, vars: {} };
  const { available, unavailable } = repoChoices(repos ?? []);
  const state = { busy: false };
  let late = false; // a save did not answer in time
  return modal(existing ? `Edit watcher ${w.id}` : "Add a watcher", (close) => {
    const id = input(w.id, { class: "mono", placeholder: "my-repo", disabled: !!existing });
    const repo = h("select", { name: "repo", onChange: () => showFor() }, available.map((r) => h("option", { value: r.id }, `${r.url} — ${r.account?.email ?? "unknown owner"}`)));
    if (available.length) repo.value = available[0].id;
    // A local project (no GitHub) cannot have the options that need GitHub; its trigger is the state go.
    const isLocal = () => (existing ? String(existing.github_repo ?? "").startsWith("local:") : (repos ?? []).find((r) => r.id === repo.value)?.method === "local");
    const flow = input(w.flow, { class: "mono", list: "watcher-flows", onChange: () => {
      showFor();
      void load();
    } });
    const sources = { ...SOURCES, ...(OLD_SOURCES[w.source] ? { [w.source]: OLD_SOURCES[w.source] } : {}) };
    const source = h("select", { name: "source", onChange: () => {
      if (DEFAULT_FLOWS[source.value] && Object.values(DEFAULT_FLOWS).includes(flow.value)) flow.value = DEFAULT_FLOWS[source.value];
      if (source.value === "schedule" && /^\d+(s|m)$/.test(every.value)) every.value = "7d";
      showFor();
      void load();
    } }, Object.entries(sources).map(([v, label]) => h("option", { value: v }, label)));
    source.value = w.source;
    const task = h("textarea", { rows: 3, placeholder: "What the chore should do each time", value: w.task ?? "" });
    const branch = input(w.branch ?? "", { class: "mono", placeholder: "default branch" });
    const exclude = input((w.exclude_labels ?? []).join(", "), { class: "mono", placeholder: "e.g. geni, wontfix" });
    const at = input(w.at ?? "", { class: "mono", placeholder: "HH:MM (optional)" });
    const tz = input(w.timezone ?? "", { class: "mono", placeholder: Intl.DateTimeFormat().resolvedOptions().timeZone });
    const label = input(w.label, { class: "mono" });
    const releaseBuild = check(w.release_build, "Build release files after each release");
    const every = input(w.every, { class: "mono", placeholder: "5m" });
    // A text control, not type=number: a browser gives "" for text like "abc", which would look like "use the default".
    const max = input(String(w.max_per_tick), { class: "mono", inputmode: "numeric" });
    const reviews = input(w.max_reviews_per_day === undefined ? "" : String(w.max_reviews_per_day), { class: "mono", inputmode: "numeric", placeholder: "no limit" });
    const vars = h("textarea", { rows: 3, class: "mono", placeholder: "test_cmd=npm test\nrequire_approval=yes" });
    const fieldsBox = h("div", { class: "stack" });
    // The variables as typed so far, whatever the flow describes. The fields and the box show parts of it; values with a line
    // break (a list) cannot go in the one-line-per-variable box: each gets a text area of its own, named after the variable.
    let draft = { ...(w.vars ?? {}) };
    let areas = {};
    const held = () => Object.fromEntries(Object.entries(areas).map(([k, a]) => [k, a.value]).filter(([, v]) => v !== ""));
    let stray = [];
    let shown = null;
    const fold = () => {
      const next = held();
      stray = [];
      for (const line of vars.value.split("\n").map((l) => l.trim()).filter(Boolean)) {
        const i = line.indexOf("=");
        if (i < 1) stray.push(line);
        else next[line.slice(0, i).trim()] = line.slice(i + 1).trim();
      }
      return shown ? mergeVars(next, shown.read({ lenient: true }).values) : next;
    };
    let lastInfo = {};
    let lastDefaults = {};
    const render = (info, defaults) => {
      lastInfo = info;
      lastDefaults = defaults;
      const { fields: own, rest } = splitVars(draft, info);
      const multi = Object.entries(rest).filter(([, v]) => v.includes("\n"));
      areas = Object.fromEntries(multi.map(([k, v]) => [k, h("textarea", { rows: 3, class: "mono", "aria-label": k, value: v })]));
      vars.value = [...Object.entries(rest).filter(([k]) => !(k in areas)).map(([k, v]) => `${k}=${v}`), ...stray].join("\n");
      shown = varFields({ info, defaults, values: own });
      fieldsBox.replaceChildren(...(shown.el ? [shown.el] : []),
        ...multi.map(([k]) => f(k, areas[k], "Not described by the flow. Empty the box to remove the variable.")));
    };
    const flowName = () => {
      const x = flow.value.trim();
      return !x || x === "default" ? DEFAULT_FLOWS[source.value] : x;
    };
    // The newest load wins. Typing goes on while it runs; what was typed is read when the answer arrives, and Save waits for it.
    let seq = 0;
    let loading = null;
    const load = () => {
      const mine = ++seq;
      const name = flowName();
      const run = (async () => {
        let r = null;
        try {
          r = name && /^[\w-]+$/.test(name) ? await api.flow(name) : null;
        } catch {
          r = null;
        }
        if (mine !== seq) return;
        draft = fold();
        const info = r?.var_info && typeof r.var_info === "object" && !Array.isArray(r.var_info) ? r.var_info : {};
        render(info, r?.vars ?? {});
      })();
      loading = run;
      void run.finally(() => { if (loading === run) loading = null; });
      return run;
    };
    render({}, {});
    const opts = watcherOptions(w, flows);
    // Quick setup (new watcher only): an answer fills the form fields, so Save sends what the fields show.
    const applySetup = (answers) => {
      const s = setupSettings(answers);
      draft = mergeVars(fold(), s.vars);
      render(lastInfo, lastDefaults);
      max.value = String(s.max_per_tick);
      opts.controls.one_at_a_time.checked = s.one_at_a_time;
    };
    const quick = existing ? null : quickSetup({ answers: SETUP_PRESETS.find((p) => p.id === DEFAULT_PRESET).answers, onChange: applySetup });
    const enabled = check(w.enabled, "Enabled");
    const err = h("p", { class: "status bad flush", role: "alert" });
    const why = reasonField();
    const fields = { id, flow, label, exclude, every, max, reviews, task, branch, at, timezone: tz, vars, source, releaseBuild: releaseBuild.el };
    const PAIRS = [[/^vars:/, "vars"], ...ID_PAIRS, [/^flow:/, "flow"], [/^label:/, "label"], [/^exclude_labels:/, "exclude"],
      [/^every:/, "every"], [/^max_per_tick:/, "max"], [/^max_reviews_per_day:/, "reviews"], [/^task:/, "task"], [/^branch:/, "branch"], [/^at:/, "at"], [/^timezone:/, "timezone"], [/^source:/, "source"], [/^release_build:/, "releaseBuild"]];
    const mark = (m) => {
      const controls = shown?.controls ?? {};
      const named = /^vars\.([\w-]+):/.exec(String(m ?? ""))?.[1];
      const own = opts.fieldOf(m);
      if (own) opts.reveal(own);
      const target = (named && controls[named]) || own || fields[fieldFor(m, PAIRS)];
      if (target && hasChild(advanced, target)) advanced.open = true;
      showError(err, m, { fields: [...Object.values(fields), ...Object.values(controls), ...Object.values(opts.controls)], field: target });
    };
    const noRepo = !existing && !available.length;
    let waiting = false;
    // The preview on the screen: the body it was made for and the value the save sends.
    let pending = null;
    const previewBox = h("div", { "aria-live": "polite" });
    const forget = () => {
      pending = null;
      save.textContent = "Save watcher";
    };
    // An error of the confirmed save: the preview does not count any more.
    const markStale = (m) => {
      if (m) {
        forget();
        previewBox.replaceChildren();
      }
      mark(m);
    };
    const preview = async (body, repoId) => {
      state.busy = true;
      save.disabled = true;
      mark("");
      forget();
      previewBox.replaceChildren();
      try {
        const p = await (existing ? api.previewRepoWatcherChange(repoId, existing.id, body) : api.previewRepoWatcher(repoId, body));
        previewBox.replaceChildren(previewView(p));
        if (p.ok) {
          pending = { json: JSON.stringify([repoId, body]), shown: p.shown };
          save.textContent = "Confirm and save";
        }
        save.disabled = false;
        if (!p.ok) mark(problemLine(p.problems[0]));
      } catch (e) {
        save.disabled = false;
        mark(e instanceof TypeError ? "Could not reach the server." : e.message);
      } finally {
        state.busy = false;
      }
    };
    const save = h("button", { class: "primary", disabled: noRepo, onClick: async () => {
      if (state.busy || noRepo || waiting) return;
      waiting = true;
      try {
        let p = loading;
        while (p) {
          await p;
          p = loading;
        }
      } finally {
        waiting = false;
      }
      if (state.busy) return;
      const parsed = parseVars(vars.value);
      if (parsed.error) return void mark(parsed.error);
      const read = shown.read();
      if (read.error) return void mark(read.error);
      const body = repoWatcherBody({
        id: id.value, source: source.value, flow: flow.value, label: label.value, exclude: exclude.value, every: every.value, max: max.value, reviews: reviews.value,
        enabled: enabled.el.checked, vars: mergeVars({ ...held(), ...parsed.vars }, read.values), task: task.value, branch: branch.value, at: at.value, timezone: tz.value, releaseBuild: isLocal() ? false : releaseBuild.el.checked, options: opts.values(),
      }, !!existing);
      const repoId = existing ? existing.repoId : repo.value;
      // first the preview; a form that changed since then gets a new one
      if (pending?.json !== JSON.stringify([repoId, body])) return preview(body, repoId);
      const confirmed = pending.shown;
      const send = async () => {
        try {
          return await (existing ? api.saveRepoWatcher(repoId, existing.id, body, confirmed, why.value()) : api.addRepoWatcher(repoId, body, confirmed, why.value()));
        } catch (e) {
          if (e?.late) late = true;
          throw e;
        }
      };
      return guarded(state, save, send, close, markStale)();
    } }, "Save watcher");
    const labelPart = f("Trigger label", label);
    const localNote = h("p", { class: "muted text-sm flush" }, 'A local project: the watcher starts the changes set to "Yes, build this" (state go). Review comments, CI failures and release files need GitHub.');
    const labelField = h("div", { class: "grid" }, labelPart, f("Skip GitHub issues or pull requests with these labels", exclude));
    const reviewsField = f("Reviews per day (at most)", reviews, "Empty: no limit. The repository's daily budget applies too.");
    const atField = h("div", { class: "grid" }, f("Once a day at", at, "Instead of every interval"), f("Time zone", tz));
    const taskField = h("div", {}, f("Chore", task, "Becomes the run's task. The flow opens a PR only if something changed."),
      h("div", { class: "chips mt-6" }, CHORES.map(([name, text]) => h("button", { class: "chip", type: "button", onClick: () => (task.value = text) }, name))));
    const releaseField = h("div", {}, releaseBuild.row,
      h("small", { class: "muted" }, "After each new commit on main, builds the release files on this machine and uploads them to a draft GitHub release. Needs a release-build recipe. Default: off"));
    const branchField = f("Branch to watch", branch);
    // The presets are made for the shipped issues flow; another flow may ignore these variables.
    const quickFits = () => source.value === "issues" && flowName() === DEFAULT_FLOWS.issues;
    const showFor = () => {
      if (quick) {
        quick.el.hidden = !quickFits();
        if (quick.el.hidden) advanced.open = true;
      }
      labelField.hidden = source.value !== "issues" && source.value !== "pr-review";
      reviewsField.hidden = source.value !== "pr-review";
      taskField.hidden = source.value !== "schedule";
      atField.hidden = source.value !== "schedule";
      const local = isLocal();
      if (local) releaseBuild.el.checked = false;
      releaseField.hidden = source.value !== "schedule" || local;
      labelPart.hidden = local || source.value === "pr-review";
      localNote.hidden = !local;
      branchField.hidden = source.value !== "ci-failures";
      opts.showFor(source.value);
    };
    const advanced = h("details", {}, h("summary", {}, "Advanced settings"), h("div", { class: "stack" },
      h("div", { class: "grid" }, f("Flow", flow), labelField, branchField),
      h("div", { class: "grid" }, f("Check every", every, "e.g. 5m, 1h — for chores: how often it runs, e.g. 1d, 7d"), f("Max new runs per check", max)),
      reviewsField,
      fieldsBox,
      f("Variables for each run", vars, "For variables the flow does not describe. One name=value per line. github_repo and issue/pr are set automatically."),
      opts.el));
    advanced.open = !quick;
    showFor();
    const repoField = existing
      ? f("Repository", h("span", { class: "mono" }, existing.github_repo || existing.repoId))
      : available.length ? f("Repository", repo)
        : !(repos ?? []).length
          ? h("p", { class: "status bad flush", role: "alert" }, "No repositories yet. ", h("a", { href: "#/repos" }, "Add one under My repositories."))
          : h("p", { class: "status bad flush", role: "alert" }, "No connected repository can have a watcher.");
    void load();
    return h("div", { class: "stack" },
      h("datalist", { id: "watcher-flows" }, (flows ?? []).map((x) => h("option", { value: x.name }))),
      repoField,
      localNote,
      !existing && unavailable.length
        ? h("div", { class: "muted text-sm" }, h("div", {}, "Not available:"),
          unavailable.map(({ repo: r, reason }) => h("div", {}, `${r.url} — ${reason}`)))
        : null,
      f("Id", id),
      f("Source", source),
      quick?.el,
      taskField,
      atField,
      releaseField,
      advanced,
      enabled.row, why.node, previewBox, err, h("div", { class: "row" }, h("span", { class: "spacer" }), save));
  }, { busy: () => state.busy }).then((v) => v ?? (late ? true : v));
}

/** Add or edit the monitor: id, interval, enabled. `save({ id, every, enabled })` may throw; its message shows in the dialog. */
export function monitorDialog(existing, save) {
  const w = existing ?? { id: "monitor", every: "1h", enabled: true };
  const state = { busy: false };
  return modal(existing ? `Edit watcher ${w.id}` : "Add the monitor", (close) => {
    const id = input(w.id, { class: "mono", disabled: !!existing });
    const every = input(w.every, { class: "mono", placeholder: "1h" });
    const enabled = check(w.enabled, "Enabled");
    const err = h("p", { class: "status bad flush", role: "alert" });
    const fields = { id, every };
    const mark = (m) => showError(err, m, { fields: Object.values(fields), field: fields[fieldFor(m, [...ID_PAIRS, [/"watchers"[\s\S]*"every"/, "every"], [/"[\w-]+": every:/, "every"], [/^every:/, "every"]])] });
    const go = h("button", { class: "primary", onClick: () =>
      guarded(state, go, () => save({ id: id.value.trim(), every: every.value.trim(), enabled: enabled.el.checked }), close, mark)() }, "Save watcher");
    return h("div", { class: "stack" },
      h("p", { class: "muted flush" }, "The monitor checks the Foundry itself for problems. It is saved in config.yaml."),
      f("Id", id), f("Check every", every, "e.g. 5m, 1h"), enabled.row, err, h("div", { class: "row" }, h("span", { class: "spacer" }), go));
  }, { busy: () => state.busy });
}
