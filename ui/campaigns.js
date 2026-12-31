import { api } from "./api.js";
import { confirmDialog, h, mount, table } from "./dom.js";
import { statusPill } from "./icons.js";
import { field, textArea, textInput } from "./kit/forms.js";
import {
  approveFormShown, campaignHref, campaignStateView, controlDoneText, controlsShown, countsText, listRows, noAnswerText, parseApproveForm, parseCreateForm,
  parseStartForm, repoRows, spendText, startShown, takeBackItems,
} from "./campaigns-model.js";
import { emptyState, errorState, explainError, loadingState, permissionState, staleNote } from "./states.js";
import { collectionPage, detailPage } from "./templates.js";

// The Campaigns pages: the list (GET /api/campaigns) with the create form, and one campaign (GET /api/campaigns/:id).
// The server decides which rows a person may see; ui/campaigns-model.js turns the answer into words.

const section = (id, title, ...body) => h("section", { class: "card campaign-section", "aria-labelledby": `campaign-${id}` }, h("h2", { id: `campaign-${id}` }, title), ...body);
const external = (href, text) => h("a", { href, target: "_blank", rel: "noopener" }, text);
const gone = () => permissionState("This campaign is not there, or you cannot see it.", { href: "#/campaigns", label: "Campaigns" });
const noAnswer = (e) => !e?.status;

/** The row of one repository of a campaign. */
function repoRow(r) {
  return h("tr", {},
    h("td", {}, h("strong", {}, r.name)),
    h("td", {}, statusPill(r.state.semantic, r.state.word)),
    h("td", {}, r.story ? (r.story.href ? external(r.story.href, r.story.text) : r.story.text) : "—"),
    h("td", {}, r.pullRequest ? external(r.pullRequest.href, r.pullRequest.text) : "—"),
    h("td", {}, r.reason || "—"));
}

/** A new key for one create request: 16 random bytes as 32 hex characters. */
function newKey() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** A labelled text field with its error under it. `state` holds the value and the error of each key. */
function textField(state, key, label, opts) {
  const { area = false, hint, rows, type } = opts ?? {};
  const props = { value: state.values[key] ?? "", onInput: (e) => { state.values[key] = e.target.value; }, disabled: state.busy };
  const control = area ? textArea({ ...props, rows: rows ?? 4 }) : textInput({ ...props, ...(type ? { type } : {}) });
  return field({ label, hint, error: state.errors[key] }, control);
}

/** Draws the page of the list into `box`. Returns the cleanup function. */
export async function renderCampaigns(box, opts) {
  const { readOnly = false, a = api, nav = (href) => { location.hash = href; } } = opts ?? {};
  let closed = false;
  let seq = 0;
  let list = null;
  let at = null;
  let notice = null;
  let bodyOf = () => loadingState("Loading campaigns", { shape: "table", rows: 4 });
  const form = { values: { title: "", text: "", repos: "", search: "" }, errors: {}, error: null, busy: false };
  let pending = null;

  const listNode = () => {
    const rows = listRows(list);
    const damaged = Number(list?.damaged) > 0
      ? h("p", { class: "muted", role: "status" }, `${list.damaged} campaign ${list.damaged === 1 ? "file is" : "files are"} damaged and not shown. They are kept as they are; see the server log.`)
      : null;
    if (!rows.length) return damaged ? h("div", {}, damaged, emptyState("No campaigns yet.")) : emptyState("No campaigns yet.");
    const tbl = table(["Campaign", "State", "Repositories", "Created"], rows.map((r) => h("tr", {},
      h("td", {}, h("a", { href: r.href }, h("strong", {}, r.title))),
      h("td", {}, statusPill(r.state.semantic, r.state.word)),
      h("td", {}, r.hidden > 0 ? `${r.repos} (${r.hidden} not shown)` : String(r.repos)),
      h("td", {}, r.created))), { cards: true, caption: "Campaigns" });
    return damaged ? h("div", {}, damaged, tbl) : tbl;
  };

  const formNode = () => section("new", "New campaign",
    form.error,
    h("form", { novalidate: "", onSubmit: (e) => { e.preventDefault(); void create(); } },
      textField(form, "title", "Title"),
      textField(form, "text", "The change", { area: true, hint: "One paragraph, no line breaks." }),
      textField(form, "repos", "Repositories", { area: true, rows: 3, hint: "One name per line, like owner/name." }),
      textField(form, "search", "Or a search", { hint: "Leave the repositories empty and give a search instead." }),
      h("button", { type: "submit", class: "primary", "data-focus": "create-campaign", disabled: form.busy }, form.busy ? "Creating…" : "Create campaign")));

  const draw = () => {
    if (closed) return;
    mount(box, collectionPage({
      title: "Campaigns",
      actions: [list ? staleNote(at) : null, h("button", { type: "button", class: "small", "data-focus": "refresh", onClick: () => void load() }, "↻ Refresh")],
      notices: notice,
      list: [bodyOf(), readOnly ? null : formNode()],
    }));
  };

  const load = async () => {
    const n = ++seq;
    if (!list) {
      bodyOf = () => loadingState("Loading campaigns", { shape: "table", rows: 4 });
      draw();
    }
    let got;
    try {
      got = await a.campaigns();
    } catch (e) {
      if (closed || n !== seq) return;
      if (list) notice = staleNote(at, { failed: true, onRetry: () => void load() });
      else bodyOf = () => errorState(explainError(e, { what: "Could not load the campaigns." }), { onRetry: () => void load() });
      draw();
      return;
    }
    if (closed || n !== seq) return;
    list = got;
    at = Date.now();
    notice = null;
    bodyOf = listNode;
    draw();
  };

  async function create() {
    if (form.busy) return;
    const parsed = parseCreateForm(form.values);
    form.error = null;
    if (parsed.errors) {
      form.errors = parsed.errors;
      draw();
      return;
    }
    form.errors = {};
    form.busy = true;
    draw();
    // The same request keeps its key, so pressing Create again after a lost answer cannot make a second campaign.
    const sent = JSON.stringify(parsed.body);
    if (!pending || pending.sent !== sent) pending = { key: newKey(), sent };
    try {
      const made = await a.createCampaign(parsed.body, pending.key);
      pending = null;
      form.busy = false;
      if (closed) return;
      if (made?.id) nav(campaignHref(made.id));
      else await load();
    } catch (e) {
      form.busy = false;
      if (closed) return;
      if (noAnswer(e)) {
        // The answer was lost: the campaign may exist. The form and the key stay: the same request again is safe.
        form.error = h("p", { class: "muted", role: "status" }, "The campaign may have been created. Press Create campaign again: the same request does not make a second one.");
        await load();
      } else {
        form.error = errorState(explainError(e, { what: "Could not create the campaign." }));
        draw();
      }
    }
  }

  draw();
  await load();
  return () => {
    closed = true;
  };
}

/** Draws the page of one campaign into `box`. Returns the cleanup function. */
export async function renderCampaign(box, opts) {
  const { id, readOnly = false, a = api, onName, ask = confirmDialog } = opts ?? {};
  let closed = false;
  let seq = 0;
  let view = null;
  let at = null;
  let notice = null;
  let title = "Campaign";
  let bodyOf = () => loadingState("Loading the campaign", { shape: "detail", rows: 6 });
  const approve = { values: { parallel: "", cap: "" }, errors: {}, error: null, busy: false };
  const start = { values: { dryRun: "" }, errors: {}, error: null, busy: false };

  const approveSection = () => section("approve", "Approve",
    h("p", { class: "muted" }, "The dry run is done. Set how many changes run at once and the most to spend. You can approve again later to change them."),
    approve.error,
    h("form", { novalidate: "", onSubmit: (e) => { e.preventDefault(); void act(approve, parseApproveForm, a.approveCampaign, "Could not approve the campaign."); } },
      textField(approve, "parallel", "Changes at once", { hint: "1 to 20. Leave empty for the default." }),
      textField(approve, "cap", "Spending cap in dollars", { hint: "Required. Dry-run costs count toward it." }),
      h("button", { type: "submit", class: "primary", "data-focus": "approve-campaign", disabled: approve.busy }, approve.busy ? "Approving…" : "Approve")));

  const startSection = () => section("start", "Start the dry run",
    h("p", { class: "muted" }, "A dry run files a change in a few of the repositories first."),
    start.error,
    h("form", { novalidate: "", onSubmit: (e) => { e.preventDefault(); void act(start, parseStartForm, a.startCampaign, "Could not start the dry run."); } },
      textField(start, "dryRun", "Repositories in the dry run", { hint: "1 to 5. Leave empty for the default." }),
      h("button", { type: "submit", class: "primary", "data-focus": "start-campaign", disabled: start.busy }, start.busy ? "Starting…" : "Start the dry run")));

  const ctl = { busy: false, error: null, message: "" };
  const LABEL = { pause: "Pause", resume: "Resume", stop: "Stop", "take-back": "Take back" };
  const WHAT = { pause: "Could not pause the campaign.", resume: "Could not resume the campaign.", stop: "Could not stop the campaign.", "take-back": "Could not take the campaign back." };

  const controlSection = () => section("control", "Control",
    h("p", { class: "muted" }, "Pause stops filing new stories. Stop ends the campaign for good. Take back closes what it filed."),
    h("div", { class: "row" }, controlsShown(view.state).map((action) => h("button", {
      type: "button",
      class: action === "stop" || action === "take-back" ? "danger" : "",
      "data-focus": `campaign-${action}`,
      disabled: ctl.busy,
      onClick: () => void control(action),
    }, LABEL[action]))));

  /** The body of the take-back dialog: what would be closed, and what is left alone. */
  function takeBackBody(items) {
    const unknownText = "These repositories are not known yet. Confirm checks them too and closes what it finds.";
    return h("div", { class: "stack" },
      items.stories.length
        ? h("ul", {}, items.stories.map((s) => h("li", {},
          h("strong", {}, s.name), " ",
          s.story ? (s.story.href ? external(s.story.href, s.story.text) : s.story.text) : "",
          s.pullRequests.map((p) => h("span", {}, " ", external(p.href, `pull request ${p.text}`))),
          h("div", { class: "muted" }, `${s.cancel} waiting ${s.cancel === 1 ? "run is" : "runs are"} cancelled, ${s.running} running ${s.running === 1 ? "run is" : "runs are"} left running.`))))
        : h("p", {}, "No filed stories are known yet."),
      items.unknown.length ? h("p", {}, `Not known yet: ${items.unknown.join(", ")}. ${unknownText}`) : null,
      items.notFiled.length ? h("p", { class: "muted" }, `Never filed: ${items.notFiled.join(", ")}.`) : null,
      h("p", {}, items.notReverted));
  }

  /** Runs one control action. Nothing is sent twice by itself; after any outcome but a cancel the state is read again. */
  async function control(action) {
    if (ctl.busy) return;
    ctl.busy = true;
    ctl.error = null;
    ctl.message = "";
    draw();
    try {
      let answer;
      if (action === "pause") answer = await a.pauseCampaign(id);
      else if (action === "resume") answer = await a.resumeCampaign(id);
      else if (action === "stop") {
        const yes = await ask({ title: "Stop this campaign?", text: "No more stories are filed and the trigger labels come off the filed ones. This cannot be undone.", confirm: "Stop campaign", cancel: "Cancel" });
        if (closed) return;
        if (!yes) {
          ctl.busy = false;
          draw();
          return;
        }
        answer = await a.stopCampaign(id);
      } else {
        const preview = await a.takeBackPreview(id);
        if (closed) return;
        const yes = await ask({ title: "Take back this campaign?", body: takeBackBody(takeBackItems(preview)), confirm: "Take back", cancel: "Cancel" });
        if (closed) return;
        if (!yes) {
          ctl.busy = false;
          draw();
          return;
        }
        answer = await a.takeBackCampaign(id, preview?.confirm?.token);
      }
      if (closed) return;
      ctl.message = controlDoneText(action, answer);
    } catch (e) {
      if (closed) return;
      const words = noAnswerText(e);
      ctl.error = errorState(explainError(words ? { message: words } : e, { what: WHAT[action] }));
      // The alert is drawn now, before the reload, so a slow or failed reload cannot hide it.
      draw();
    }
    await load();
    ctl.busy = false;
    draw();
  }

  const sectionsOf = () => {
    const rows = repoRows(view);
    return [
      view.state === "dry_run" ? h("p", { class: "muted" }, "The approve form appears when the dry run is done.") : null,
      !readOnly && approveFormShown(view.state) ? approveSection() : null,
      !readOnly && startShown(view.state) ? startSection() : null,
      !readOnly && controlsShown(view.state).length ? controlSection() : null,
      section("repos", "Repositories",
        rows.length ? table(["Repository", "State", "Change", "Pull request", "Reason"], rows.map(repoRow), { cards: true, caption: "Repositories of this campaign" })
          : h("p", { class: "muted" }, "No repositories to show.")),
    ];
  };

  const draw = () => {
    if (closed) return;
    const state = view ? campaignStateView(view.state) : null;
    mount(box, detailPage({
      title,
      back: { href: "#/campaigns", label: "Campaigns", focus: "back-campaigns" },
      actions: [view ? staleNote(at) : null, h("button", { type: "button", class: "small", "data-focus": "refresh", onClick: () => void load() }, "↻ Refresh")],
      notices: [notice, ctl.error, ctl.message ? h("p", { role: "status" }, ctl.message) : null],
      meta: view ? [
        statusPill(state.semantic, state.word),
        h("p", {}, countsText(view.repos, view.hiddenRepos ?? 0)),
        spendText(view) ? h("p", {}, spendText(view)) : null,
        view.parallel ? h("p", { class: "muted" }, `${view.parallel} at once${view.approvedBy ? `, approved by ${view.approvedBy}` : ""}`) : null,
      ] : null,
      sections: bodyOf(),
    }));
  };

  const load = async () => {
    const n = ++seq;
    if (!view) {
      bodyOf = () => loadingState("Loading the campaign", { shape: "detail", rows: 6 });
      draw();
    }
    let got;
    try {
      got = await a.campaign(id);
    } catch (e) {
      if (closed || n !== seq) return;
      if (e?.status === 403 || e?.status === 404) {
        view = null;
        notice = null;
        bodyOf = gone;
      } else if (view) {
        notice = staleNote(at, { failed: true, onRetry: () => void load() });
      } else {
        bodyOf = () => errorState(explainError(e, { what: "Could not load the campaign." }), { onRetry: () => void load() });
      }
      draw();
      return;
    }
    if (closed || n !== seq) return;
    view = got;
    at = Date.now();
    notice = null;
    title = typeof got.title === "string" && got.title ? got.title : "Campaign";
    onName?.(title);
    bodyOf = sectionsOf;
    draw();
  };

  /** Runs approve or start: check the form, send once, then show the new state. After a lost answer the state is read again first. */
  async function act(f, parse, send, what) {
    if (f.busy) return;
    const parsed = parse(f.values);
    f.error = null;
    if (parsed.errors) {
      f.errors = parsed.errors;
      draw();
      return;
    }
    f.errors = {};
    f.busy = true;
    draw();
    try {
      await send(id, parsed.body);
    } catch (e) {
      if (closed) return;
      f.error = errorState(explainError(e, { what }));
      // No answer: the server may have done it. Read the state again before the button works again.
      if (noAnswer(e)) await load();
      f.busy = false;
      draw();
      return;
    }
    f.busy = false;
    if (closed) return;
    await load();
  }

  draw();
  await load();
  return () => {
    closed = true;
  };
}
