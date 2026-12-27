import { api } from "./api.js";
import { h, mount, table, tableBox, toast } from "./dom.js";
import { emptyState, errorState, explainError, loadingState, permissionState } from "./states.js";

// The pages of the faults a product reported (#1804): the list of one repository (#/product-faults?repo=owner/name) and one fault
// (#/product-faults/<id>). The server cleans every text; this file only draws it, as text nodes (never as HTML).

const GONE = "This fault is not there, or you cannot see it.";
const VERDICTS = { bug: "Bug", "one-off": "One-off" };
const REPO = /^[\w.-]+\/[\w.-]+$/;

/** The words for the verdict of a fault: "For a person" wins, then "Bug" and "One-off"; "Not looked at yet" without a verdict. */
export function verdictText(f) {
  if (f?.forPerson) return "For a person";
  return VERDICTS[f?.verdict] ?? "Not looked at yet";
}

/** The change asked for a fault, in words: "Change #12" (a link when GitHub's address is known), the reason there is none, or "None". */
function storyNode(f) {
  if (f.story?.issue != null) {
    const text = `Change #${f.story.issue}`;
    return f.story.url ? h("a", { href: f.story.url, target: "_blank", rel: "noopener noreferrer" }, text) : text;
  }
  if (f.forPerson) return "None: a person has to fix it";
  return f.problem ?? "None";
}

/** The state of a fault after its fix: "Open", "Checking until <time>" (the window after the release) or "Gone". Text only. */
export function stateText(f) {
  if (f?.state === "verifying") return f.check?.until ? `Checking until ${new Date(f.check.until).toLocaleString()}` : "Checking";
  if (f?.state === "gone") return "Gone";
  if (f?.state === "recovered") return f.recoveredAt ? `Recovered ${new Date(f.recoveredAt).toLocaleString()}` : "Recovered";
  return "Open";
}

/** The states the repository page lists (a "gone" fault is left out; the list page has it). */
export const REPO_PAGE_STATES = ["open", "verifying", "recovered"];

const stateCount = (faults, state) => faults.filter((f) => (f.state ?? "open") === state).length;

/**
 * The "Product faults" section of the repository page (#1808): the open, checking and recovered faults of one GitHub repository, from
 * the list route (no fault text). Each title links to the fault page, which shows the text only to admins and the owner.
 * `note(what, error, retry)` draws a load error the way the page does. Returns `{ el }`.
 */
export function productFaultsPart(repo, { a = api, note } = {}) {
  const el = h("div", {});
  let loads = 0;
  const again = () => h("button", { type: "button", onClick: reload }, "Read again");
  const draw = (got) => {
    const faults = (got?.faults ?? []).filter((f) => REPO_PAGE_STATES.includes(f.state ?? "open"));
    const parts = [];
    for (const [state, word] of [["open", "open"], ["verifying", "checking after a fix"], ["recovered", "recovered"]]) {
      const n = stateCount(faults, state);
      if (n) parts.push(`${n} ${word}`);
    }
    const rows = faults.map((f) => h("tr", {},
      h("td", {}, h("a", { href: `#/product-faults/${encodeURIComponent(f.id)}` }, f.title)),
      h("td", {}, stateText(f)),
      h("td", {}, verdictText(f)),
      h("td", {}, storyNode(f)),
      h("td", {}, String(f.count)),
      h("td", {}, when(f.lastSeen))));
    mount(el,
      faults.length ? h("p", { class: "muted" }, parts.join(", ")) : h("p", { class: "muted" }, "No open faults."),
      damageNote(got),
      faults.length ? table(["Fault", "State", "Verdict", "Change", "Seen", "Last seen"], rows, { label: "Product faults of this repository" }) : null,
      h("div", { class: "row" },
        h("a", { href: `#/product-faults?repo=${encodeURIComponent(repo)}` }, "All faults of this repository"),
        again()));
  };
  const fail = (e) => {
    if (e?.status === 404 || e?.status === 403) {
      mount(el, h("p", { class: "muted" }, "You cannot see the faults of this repository."), again());
      return;
    }
    const make = note ?? ((what, err, retry) => errorState(explainError(err, { what: `Could not load ${what}.`, safe: "The rest of the page is shown." }), { onRetry: retry }));
    mount(el, make("the product faults", e, reload));
  };
  function reload() {
    const my = ++loads;
    mount(el, loadingState("Loading the product faults…", { rows: 2 }));
    // A failure while drawing (a broken answer) is shown the same way as a failed load, with Retry.
    Promise.resolve()
      .then(() => a.productFaults(repo))
      .then(
        (got) => { if (my === loads) draw(got); },
        (e) => { if (my === loads) fail(e); })
      .catch((e) => { if (my === loads) fail(e); });
  }
  reload();
  return { el };
}

const when = (t) => (t ? new Date(t).toLocaleString() : "");
// A recent loss of the record (lostAt) says more than "partial": it names the day and that older faults may be missing.
const damageNote = (got) => {
  if (got?.lostAt) return h("p", { class: "muted" }, `Damage to the fault record was found on ${when(got.lostAt)}: some older faults may be missing.`);
  return got?.partial ? h("p", { class: "muted" }, "Some records could not be read.") : null;
};
const field = (name, value) => h("tr", {}, h("th", { scope: "row" }, name), h("td", {}, value));

function repoForm(onPick) {
  const input = h("input", { id: "product-fault-repo", type: "text", placeholder: "owner/name", autocomplete: "off" });
  const form = h("form", { class: "row", onSubmit: (e) => { e.preventDefault(); const v = input.value.trim(); if (REPO.test(v)) onPick(v); } },
    h("label", { for: "product-fault-repo" }, "Repository"), input, h("button", { type: "submit", class: "primary" }, "Show faults"));
  return form;
}

/** The faults of one repository. `repo` comes from the address; without it a form asks for one. Returns a function that stops late answers from drawing. */
export async function renderProductFaultList(box, { repo, a = api } = {}) {
  let closed = false;
  const head = null; // the page shell draws the title
  const pick = (r) => { location.hash = `#/product-faults?repo=${encodeURIComponent(r)}`; };
  if (!repo || !REPO.test(repo)) {
    mount(box, head, emptyState("Choose a repository to see the faults its product reported."), repoForm(pick));
    return () => {};
  }
  mount(box, head, loadingState("Loading the faults", { rows: 4 }));
  let got;
  try {
    got = await a.productFaults(repo);
  } catch (e) {
    if (closed) return () => {};
    mount(box, head, e?.status === 404 || e?.status === 403
      ? permissionState("You cannot see the faults of this repository.", { href: "#/repos", label: "Back to repositories" })
      : errorState(explainError(e, { what: "Could not load the faults." }), { onRetry: () => void renderProductFaultList(box, { repo, a }) }));
    return () => { closed = true; };
  }
  if (closed) return () => {};
  const faults = got.faults ?? [];
  const note = damageNote(got);
  const rows = faults.map((f) => h("tr", {},
    h("td", {}, h("a", { href: `#/product-faults/${encodeURIComponent(f.id)}` }, f.title)),
    h("td", {}, verdictText(f)),
    h("td", {}, stateText(f)),
    h("td", {}, storyNode(f)),
    h("td", {}, String(f.count)),
    h("td", {}, when(f.lastSeen))));
  mount(box, head, h("p", { class: "muted" }, repo), note,
    faults.length ? table(["Fault", "Verdict", "State", "Change", "Seen", "Last seen"], rows, { label: "Product faults" }) : emptyState("This product has reported no faults."));
  return () => { closed = true; };
}

function list(items) {
  return items?.length ? h("ul", {}, items.map((t) => h("li", {}, t))) : null;
}

/** One fault with its cleaned text, its investigation and its story. `onName` gets the title for the page heading. Returns a cleanup function. */
export async function renderProductFault(box, { id, onName, a = api } = {}) {
  let closed = false;
  const back = { href: "#/repos", label: "Back to repositories" };
  mount(box, loadingState("Loading the fault", { shape: "detail", rows: 5 }));
  let got;
  try {
    got = await a.productFault(id);
  } catch (e) {
    if (closed) return () => {};
    mount(box, e?.status === 404 || e?.status === 403
      ? permissionState(GONE, back)
      : errorState(explainError(e, { what: "Could not load the fault." }), { onRetry: () => void renderProductFault(box, { id, onName, a }) }));
    return () => { closed = true; };
  }
  if (closed) return () => {};
  const f = got.fault;
  const inv = f.investigation;
  onName?.(f.title);
  const facts = tableBox(h("table", { class: "table", "aria-label": "The fault" }, h("tbody", {},
    field("Repository", f.repo),
    field("Verdict", verdictText(f)),
    field("State", stateText(f)),
    field("Change", storyNode(f)),
    field("Seen", `${f.count} ${f.count === 1 ? "time" : "times"}, first ${when(f.firstSeen)}, last ${when(f.lastSeen)}`),
    f.frame ? field("First frame", f.frame) : null)));
  const found = inv ? h("div", {},
    h("h2", {}, "What was found"),
    inv.cause ? h("p", {}, inv.cause) : null,
    inv.evidence?.length ? list(inv.evidence.map((e) => `${e.kind}: ${e.text}`)) : null,
    inv.files?.length ? [h("h3", {}, "Files"), list(inv.files)] : null,
    inv.todo ? [h("h3", {}, f.forPerson ? "For a person" : "To do"), h("p", {}, inv.todo)] : null) : null;
  const redraw = () => { if (!closed) void renderProductFault(box, { id, onName, a }); };
  mount(box, facts, hotfixBlock(f, a, id, redraw), found,
    h("h2", {}, "Fault text"), h("pre", { class: "fault-text" }, f.text));
  return () => { closed = true; };
}

const HOTFIX_WORDS = {
  waiting: "Urgent: the change waits for a decision",
  approved: "Urgent: hotfix approved",
  declined: "Urgent: built as a normal bug",
  normal: "Urgent: built as a normal bug",
};

/** The urgent part of the page (#1805): where the hotfix stands, and the buttons that fit. Each press calls the server once and draws the page again. */
function hotfixBlock(f, a, id, redraw) {
  const stage = f.hotfix;
  const canAct = stage === "waiting" && f.verdict === "bug";
  const buttons = [];
  const press = (action, label, { primary = false, disabled = false } = {}) => {
    const b = h("button", {
      type: "button",
      class: primary ? "primary" : "",
      onClick: async () => {
        b.disabled = true;
        try {
          await a.productFaultHotfix(id, action);
          redraw();
        } catch (e) {
          b.disabled = disabled;
          toast(explainError(e, { what: "Could not save this." }), "error");
        }
      },
    }, label);
    b.disabled = disabled;
    buttons.push(b);
  };
  if (!f.urgent && !f.story) press("urgent", "Mark urgent");
  if (canAct && !f.hotfixOff) press("approve", "Approve hotfix", { primary: true, disabled: !!f.approveRefused });
  if (canAct) press("decline", "Build as a normal bug");
  if (!stage && !buttons.length) return null;
  return h("div", { class: "fault-hotfix" },
    stage ? h("p", {}, HOTFIX_WORDS[stage] ?? "Urgent") : null,
    f.hotfixNote ? h("p", { class: "muted" }, f.hotfixNote) : null,
    canAct && f.hotfixOff ? h("p", { class: "muted" }, f.hotfixOff) : null,
    canAct && f.approveRefused ? h("p", { class: "muted" }, f.approveRefused) : null,
    buttons.length ? h("div", { class: "row" }, buttons) : null);
}
