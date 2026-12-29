import { api } from "./api.js";
import { h, markInvalid, mount, showUnexpected, table } from "./dom.js";
import { statusPill } from "./icons.js";
import { entityLink, pageHeader, statusSummary } from "./kit/product.js";
import { emptyState, errorState, explainError, loadingState } from "./states.js";

/** Every action a line can have; the same names as AUDIT_ACTIONS on the server, by alphabet. */
export const ACTIONS = ["ai-account-add", "ai-account-assign", "ai-account-remove", "ai-token-clear", "ai-token-set", "app-repos-change", "autonomy-demote", "autonomy-promote", "autonomy-promote-request", "autonomy-set-initial", "block", "budget-override", "campaign-pause", "campaign-resume", "campaign-stop", "campaign-take-back", "component-promote", "copilot-token-clear", "copilot-token-set","create", "credential-add", "credential-remove", "data-export-hold", "data-export-release", "data-import-confirm", "delete", "deploy-start", "deploy-token-clear", "deploy-token-set", "edit", "fault-urgent", "flow-publish", "grant-change", "help-action", "help-ask", "help-delete", "help-export", "hotfix-approve", "hotfix-decline", "install-activate", "install-resume", "install-retire", "limits-change", "link", "mail-password-clear", "mail-password-set", "mail-test",
  "password", "password-reset-mail", "platform-login-change", "policy-break-glass-end", "policy-break-glass-start", "policy-restore", "preview-start", "refinement-publish", "repo-add", "repo-change", "repo-remove", "repo-transfer", "restart-cancel", "restart-request", "role", "role-change", "role-create", "role-delete", "run-answer", "run-approve", "run-archive", "run-cancel", "run-reject",
  "run-resume", "run-start", "run-unarchive", "safe-point-restore", "scim-group-change", "scim-token-clear", "scim-token-set", "scim-user-change", "second-factor-codes", "second-factor-off", "second-factor-on", "second-factor-reset", "security-accept", "service-line", "service-line-dropped", "service-refuse", "service-request", "service-start", "service-stop", "service-token-revoke", "service-token-rotate", "settings-change", "sign-in", "skill-auto-approve", "skill-auto-update", "smoke-start", "sonar-token-clear", "sonar-token-set", "turn-answer", "turn-approve", "turn-reject", "turn-retry", "unblock", "view-as"];

/** A day from a date field ("2026-10-02") as an ISO time in the browser's time zone: its first moment, or its last with `end`. "" when it is not a real date. */
export function dayTime(day, end = false) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day ?? ""));
  if (!m) return "";
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(2000, 0, 1);
  t.setFullYear(y, mo - 1, d); // unlike the Date constructor, this keeps years 0-99 as they are
  if (t.getFullYear() !== y || t.getMonth() !== mo - 1 || t.getDate() !== d) return "";
  if (end) t.setHours(23, 59, 59, 999);
  else t.setHours(0, 0, 0, 0);
  return Number.isNaN(t.getTime()) ? "" : t.toISOString();
}

/** What is wrong with the dates, or "". */
export const filterProblem = ({ from, to }) => (from && to && from > to ? "The From date is after the To date." : "");

/** The form values as the API's filters: empty ones are left out, dates become ISO times. */
export function auditFilters({ user, action, client, from, to }) {
  const all = { user, action, client: typeof client === "string" ? client.trim() : client, from: dayTime(from), to: dayTime(to, true) };
  return Object.fromEntries(Object.entries(all).filter(([, v]) => v));
}

/** The options of the user filter: one per account, by name. */
export const userOptions = (users) => [...users]
  .sort((a, b) => String(a.name).localeCompare(String(b.name)))
  .map((u) => ({ value: u.id, label: `${u.name} (${u.email ?? "service account"})` }));

/** Who did it: the account's name, "command line" for cli, "not signed in" for anonymous. */
export function actorText(actor) {
  if (actor?.type === "cli") return "command line";
  if (actor?.type === "anonymous") return "not signed in";
  if (actor?.type === "monitor") return "monitor";
  if (actor?.type === "scim") return "directory (SCIM)";
  return actor?.name ?? "";
}

/** What it was done to: the account's name, the text, or "" for none. */
export function targetText(target) {
  if (!target) return "";
  return target.type === "text" ? target.text ?? "" : target.name ?? "";
}

/** The time as the browser's local date and time. */
export const timeText = (iso) => new Date(iso).toLocaleString();

/** The line shown when the log has more matching lines than the page shows. */
export const moreText = (n) => `Showing the newest ${n} entries. There are more: narrow the filters, or use Export CSV to get them all.`;

// Each render gets a number; answers for an older render, or that arrive after the person left the page, are dropped.
// Each page also numbers its own list loads, so only the newest list answer is drawn.
let generation = 0;
const onPage = () => {
  if (typeof location === "undefined") return true;
  try {
    return decodeURIComponent(location.hash.split("?")[0].split("/")[1] ?? "") === "audit";
  } catch {
    return false;
  }
};

const isAccount = (x) => x && x.type !== "cli" && x.type !== "anonymous" && x.type !== "monitor" && x.type !== "scim" && x.type !== "text";

/**
 * Every field of an entry for the detail row: `[{ label, value, id?, href? }]`. An account (actor or target) has its `id`, and an `href`
 * to its page. The account may be gone by now; its page then says so.
 */
export function detailFields(e) {
  const who = (x, text) => {
    const field = { value: text || "—" };
    if (isAccount(x) && x.id) {
      field.id = String(x.id);
      field.href = `#/users/${encodeURIComponent(x.id)}`;
    }
    return field;
  };
  return [
    { label: "Time", value: `${timeText(e.time)} (${e.time})` },
    { label: "Who", ...who(e.actor, actorText(e.actor)) },
    { label: "Action", value: e.action || "—" },
    { label: "Target", ...who(e.target, targetText(e.target)) },
    { label: "Detail", value: e.detail || "—" },
    { label: "Result", value: e.result || "—" },
    // the label a service account sent with X-SCF-Client (#877)
    ...(e.client ? [{ label: "Client", value: String(e.client) }] : []),
  ];
}

const fieldItem = (f) => ({ label: f.label, value: f.id ? entityLink({ kind: "user", id: f.id, label: f.value, href: f.href }) : f.value });

function auditTable(entries) {
  const open = new Set(); // the lines that are open, by place in this table
  const buttons = [];
  // The shared table draws the box and the head; the rows are mounted into its body again whenever a line opens.
  const box = table(["Time", "Who", "Action", "Target", "Result", h("span", { class: "sr-only" }, "Details")], [], { caption: "Audit log" });
  const body = box.querySelector("tbody");
  const toggle = (i) => {
    if (!open.delete(i)) open.add(i);
    draw();
    buttons[i]?.focus?.();
  };
  const row = (e, i) => {
    const opened = open.has(i);
    buttons[i] = h("button", { class: "small", "aria-expanded": String(opened), onClick: () => toggle(i) }, opened ? "Hide" : "Details");
    return h("tr", {},
      h("td", { class: "muted", title: e.time }, timeText(e.time)),
      h("td", { title: isAccount(e.actor) ? e.actor.id : null }, actorText(e.actor)),
      h("td", { class: "mono" }, e.action),
      h("td", { title: isAccount(e.target) ? e.target.id : null },
        targetText(e.target) || h("span", { class: "muted" }, "—"),
        e.detail ? h("div", { class: "muted" }, e.detail) : null),
      h("td", {}, statusPill(e.result === "failed" ? "danger" : "success", String(e.result || "ok"))),
      h("td", {}, buttons[i]));
  };
  const detail = (e) => h("tr", {}, h("td", { colspan: 6 }, statusSummary({ label: "Entry details", items: detailFields(e).map(fieldItem) })));
  function draw() {
    mount(body, entries.flatMap((e, i) => (open.has(i) ? [row(e, i), detail(e)] : [row(e, i)])));
  }
  draw();
  return box;
}

/** The Audit page (admins). Draws at once and returns its cleanup at once; the data arrives later. */
export function renderAudit(main) {
  const mine = ++generation;
  const live = () => mine === generation && onPage();
  const select = (name, first, options) => h("select", { name, class: "small-select", onChange: () => load() },
    h("option", { value: "" }, first), options.map((o) => h("option", { value: o.value }, o.label)));
  const date = (name) => h("input", { name, type: "date", class: "small-select", onChange: () => load() });
  const user = select("user", "All users", []);
  const action = select("action", "All actions", ACTIONS.map((a) => ({ value: a, label: a })));
  const client = h("input", { name: "client", type: "search", class: "small-select", maxlength: "64", onChange: () => load() });
  const from = date("from");
  const to = date("to");
  const labelled = (t, el) => h("label", { class: "row" }, h("span", { class: "muted" }, t), el);
  const exportSlot = h("span");
  const loading = () => loadingState("Loading the audit log…", { rows: 8, shape: "table" });
  const result = h("div", {}, loading());
  let loads = 0; // the number of the newest list load of this page

  const load = async () => {
    const my = ++loads;
    const values = { user: user.value, action: action.value, client: client.value, from: from.value, to: to.value };
    const problem = filterProblem(values);
    if (problem) {
      mount(exportSlot);
      // marked but not focused: this runs on `change`, while the person is still picking a date
      for (const d of [from, to]) d.setAttribute("aria-invalid", "true");
      return mount(result, errorState({ kind: "other", what: problem, safe: "The log is not changed.", next: "Fix the dates. The list then loads again." }));
    }
    markInvalid([from, to]);
    const filters = auditFilters(values);
    mount(exportSlot, h("a", { class: "btn", href: api.auditExportUrl(filters), download: "audit.csv" }, "Export CSV"));
    mount(result, loading());
    let data;
    try {
      data = await api.audit(filters);
    } catch (e) {
      if (my === loads && live()) mount(result, errorState(explainError(e, { what: "The audit log could not be loaded.", safe: "The log is not changed." }), { onRetry: load }));
      return;
    }
    if (my !== loads || !live()) return;
    mount(result,
      data.more ? h("p", { class: "status" }, moreText(data.entries.length)) : null,
      data.entries.length ? auditTable(data.entries) : emptyState("No entries."));
  };

  mount(main,
    pageHeader({ layout: "toolbar", title: "Audit", meta: h("span", { class: "muted" }, "Who did what"),
      actions: [labelled("User", user), labelled("Action", action), labelled("Client", client), labelled("From", from), labelled("To", to),
        h("span", { class: "spacer" }), exportSlot] }),
    result);

  let starts = 0; // the newest users load; Retry can be pressed again before the first answer comes
  const start = async () => {
    const my = ++starts;
    mount(result, loading());
    let users;
    try {
      users = await api.users();
    } catch (e) {
      if (my === starts && live()) mount(result, errorState(explainError(e, { what: "The list of users could not be loaded." }), { onRetry: start }));
      return;
    }
    if (my !== starts || !live()) return;
    // service accounts (#866) are not in the list of people; the filter takes them too. A failure leaves them out.
    try {
      users = [...users, ...((await api.serviceAccounts())?.accounts ?? [])];
    } catch {
      // the people alone still work
    }
    if (my !== starts || !live()) return;
    mount(user,h("option", { value: "" }, "All users"), userOptions(users).map((o) => h("option", { value: o.value }, o.label)));
    await load();
  };
  start().catch(showUnexpected);

  return () => {
    generation++;
  };
}
