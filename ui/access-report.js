import { api } from "./api.js";
import { h, mount, showUnexpected, table } from "./dom.js";
import { pageHeader } from "./kit/product.js";
import { emptyState, errorState, explainError, loadingState } from "./states.js";

/** Where a right holds: everywhere, a workspace, or one repository. */
export function whereText(a) {
  if (a.place === "everywhere") return "Everywhere";
  if (a.place === "workspace") return `Workspace ${a.workspace ?? ""}`.trim();
  if (a.place === "repository") {
    const name = a.repo || "(repository removed)";
    return a.workspace ? `${name} (workspace ${a.workspace})` : name;
  }
  return a.place === "scope" ? "Its scope" : "";
}

/** Where the right comes from, as a person reads it. */
export function sourceText(a) {
  if (a.active === false) return "Hand-set grant, waiting (groups decide)";
  switch (a.source) {
    case "local": return "Local";
    case "group": return "Identity provider group";
    case "provider": return "Identity provider";
    case "scim": return "SCIM";
    default: return String(a.source ?? "");
  }
}

/** The group names behind a group grant: the list, or a note when no current row gives it. */
export function groupsText(a) {
  if (a.source !== "group" || a.active === false) return "";
  return a.possibleGroups?.length ? a.possibleGroups.join(", ") : "no current row";
}

/** One table row per assignment; an account with none (a service account) has one row of its own. */
export function reportRows(accounts) {
  const out = [];
  for (const acc of accounts) {
    const kind = acc.kind === "service" ? "Service account" : "Person";
    const status = acc.status === "blocked" ? " (blocked)" : "";
    const base = { account: `${acc.name}${status}`, id: acc.id, kind };
    if (acc.assignments?.length) {
      for (const a of acc.assignments) {
        const where = a.reachable === false && a.active !== false ? `${whereText(a)} (not reachable now)` : whereText(a);
        out.push({ ...base, role: a.role, where, source: sourceText(a), groups: groupsText(a) });
      }
    } else if (acc.kind === "service") {
      const acts = acc.actsFor ? `acts for ${acc.actsFor.name}` : "acts for nobody";
      out.push({ ...base, role: "", where: `Scope: ${(acc.scope ?? []).join(", ") || "none"}`, source: `Token ${acc.token ?? ""}, ${acts}`.trim(), groups: "" });
    } else {
      out.push({ ...base, role: "", where: "No role", source: "", groups: "" });
    }
  }
  return out;
}

const isObject = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

/**
 * True when the answer has the shape of the report: `accounts` is a list, and each account has an id, a name, a kind and a list
 * of assignments that have a role and a place. The shared request helper turns a body that is not JSON into `{}`, so an
 * answer without `accounts` must not read as "no accounts".
 */
export function validReport(data) {
  if (!isObject(data) || !Array.isArray(data.accounts)) return false;
  if (data.note !== undefined && typeof data.note !== "string") return false;
  return data.accounts.every(validAccount);
}

const isText = (x) => typeof x === "string";
const isTextList = (x) => Array.isArray(x) && x.every(isText);
const optional = (x, ok) => x === undefined || ok(x);
const PLACES = ["everywhere", "workspace", "repository"];
const TOKEN_STATES = ["live", "expired", "revoked"];

// every field that reportRows() and the table read: a wrong type here would throw while drawing, or hide a warning
function validAssignment(s) {
  return isObject(s) && isText(s.role) && PLACES.includes(s.place) && isText(s.source) && typeof s.active === "boolean" && typeof s.reachable === "boolean"
    && optional(s.workspace, isText) && optional(s.repo, isText) && optional(s.repoId, isText) && optional(s.possibleGroups, isTextList);
}

function validAccount(a) {
  if (!isObject(a) || !isText(a.id) || !isText(a.name) || !["active", "blocked"].includes(a.status)) return false;
  if (!Array.isArray(a.assignments) || !a.assignments.every(validAssignment)) return false;
  if (a.kind === "person") return true;
  return a.kind === "service" && isTextList(a.scope) && optional(a.actsFor, (x) => isObject(x) && isText(x.name)) && optional(a.token, (t) => TOKEN_STATES.includes(t));
}

// Each render gets a number; answers for an older render, or that arrive after the person left the page, are dropped.
let generation = 0;
const onPage = () => {
  if (typeof location === "undefined") return true;
  try {
    return decodeURIComponent(location.hash.split("?")[0].split("/")[1] ?? "") === "access-report";
  } catch {
    return false;
  }
};

function reportTable(rows) {
  const cell = (v) => h("td", {}, v || h("span", { class: "muted" }, "—"));
  return table(["Account", "Kind", "Role", "Where", "Source", "Possible groups (current mapping)"],
    rows.map((r) => h("tr", {}, h("td", { title: r.id }, r.account), cell(r.kind), cell(r.role), cell(r.where), cell(r.source), cell(r.groups))),
    { caption: "Access report" });
}

/** The Access report page (admins). Draws at once and returns its cleanup at once; the data arrives later. */
export function renderAccessReport(main) {
  const mine = ++generation;
  const live = () => mine === generation && onPage();
  const result = h("div", {}, loadingState("Loading the access report…", { rows: 8, shape: "table" }));
  let loads = 0;
  let pending = null; // the request in flight: a newer load or leaving the page cancels it

  const load = async () => {
    const my = ++loads;
    pending?.abort();
    const mineCall = new AbortController();
    pending = mineCall;
    mount(result, loadingState("Loading the access report…", { rows: 8, shape: "table" }));
    let data;
    try {
      data = await api.accessReport(mineCall.signal);
    } catch (e) {
      if (my === loads && live()) mount(result, errorState(explainError(e, { what: "The access report could not be loaded.", safe: "Nothing is changed." }), { onRetry: load }));
      return;
    }
    if (my !== loads || !live()) return;
    // an answer that is not a report (a proxy's page, a cut-off body) is an error, never an empty report
    if (!validReport(data)) {
      mount(result, errorState({ kind: "other", what: "The access report came back in a form that cannot be read.", safe: "Nothing is changed.", next: "Try again. If it stays, ask whoever runs the server." }, { onRetry: load }));
      return;
    }
    // the meaning of the group names comes with the data, for every consumer of it
    let page;
    try {
      page = [
        data.note ? h("p", { class: "status" }, data.note) : null,
        data.accounts.length ? reportTable(reportRows(data.accounts)) : emptyState("No accounts."),
      ];
    } catch {
      // a report that passed the check but cannot be drawn is still an error with Retry, never a page stuck on Loading
      mount(result, errorState({ kind: "other", what: "The access report could not be shown.", safe: "Nothing is changed.", next: "Try again. If it stays, ask whoever runs the server." }, { onRetry: load }));
      return;
    }
    mount(result, ...page);
  };

  mount(main,
    pageHeader({ layout: "toolbar", title: "Access report", meta: h("span", { class: "muted" }, "Who holds which role, where, and why"),
      actions: [h("span", { class: "spacer" }),
        h("a", { class: "btn", href: api.accessReportExportUrl("csv"), download: "access-report.csv" }, "Export CSV"),
        h("a", { class: "btn", href: api.accessReportExportUrl("json"), download: "access-report.json" }, "Export JSON")] }),
    result);
  load().catch(showUnexpected);

  return () => {
    generation++;
    pending?.abort();
  };
}
