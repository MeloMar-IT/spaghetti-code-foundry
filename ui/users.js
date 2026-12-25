import { api } from "./api.js";
import { errorText, linkHash } from "./auth.js";
import { fieldFor, h, modal, mount, showError, showUnexpected, timeAgo, toast } from "./dom.js";
import { renderSimpleProjects } from "./admin-repos.js";
import { defaultGo } from "./filters.js";
import { statusPill } from "./icons.js";
import { LIMIT_FIELDS, limitParts, limitsPatch, readLimits } from "./user-limits.js";
import { requireSecondFactorBox } from "./second-factor.js";
import { table } from "./kit/display.js";
import { pageHeader } from "./kit/product.js";
import { emptyState, loadingState, staleNote } from "./states.js";

const text = (s) => String(s ?? "").trim();
const ROLES = ["user", "admin"];

export const browserPage = {
  origin: () => location.origin,
  clipboard: () => (typeof navigator === "undefined" ? undefined : navigator.clipboard),
  reload: () => location.reload(),
  go: (to) => location.assign(to),
};

/** True when the account uses the Simple view (a row without `view` does not). */
export const isSimple = (u) => u?.view === "simple";
export const VIEW_TEXT = { simple: "Simple", advanced: "Advanced", admin: "Admin" };

/** True while the account is locked after too many wrong tries (`lockedUntil` is a time in the future). */
export const isLocked = (u, now = Date.now()) => !!u.lockedUntil && Date.parse(u.lockedUntil) > now;

/** True for a mirror account of the identity provider (it has no password here). */
export const isProvider = (u) => u?.provider === true;

/** The account's status in words: blocked wins over "account system", then "no password yet", then "locked". */
export const statusText = (u, now = Date.now()) =>
  u.status === "blocked" ? "blocked" : isProvider(u) ? "account system" : !u.hasPassword ? "no password yet" : isLocked(u, now) ? "locked" : "active";

/** The status semantic of an account, in the order of `statusText`. */
export const userSemantic = (u, now = Date.now()) =>
  u.status === "blocked" ? "danger" : isProvider(u) ? "success" : !u.hasPassword ? "neutral" : isLocked(u, now) ? "warning" : "success";

/** The classes of the status pill. */
export const pillClass = (u, now = Date.now()) => `pill sem-${userSemantic(u, now)}`;

/** The status pill of an account: icon and word. */
export const userStatusPill = (u, now = Date.now()) => statusPill(userSemantic(u, now), statusText(u, now));

/** When the account last signed in, or "never". */
export const lastSignInText = (u) => (u.lastSignIn ? timeAgo(u.lastSignIn) : "never");

/**
 * The buttons of a row, in order. A link is offered exactly when the account has no password, a reset exactly when it
 * has one. Unlock is offered for a locked account that has a password (also when it is blocked). A provider account
 * has no edit, link or reset: its name, e-mail and password live in the account system.
 */
export const actionsFor = (u, now = Date.now()) =>
  isProvider(u)
    ? ["limits", "app", u.status === "blocked" ? "unblock" : "block", ...(u.role === "user" ? ["view"] : []), "delete"]
    : [
        "edit",
        "limits",
        "app",
        u.hasPassword ? "reset" : "link",
        ...(u.secondFactor === true ? ["second-factor"] : []),
        ...(u.hasPassword && isLocked(u, now) ? ["unlock"] : []),
        u.status === "blocked" ? "unblock" : "block",
        ...(u.role === "user" ? ["view"] : []),
        "delete",
      ];

/** For a blocked account: why its link does not work yet. Empty for any other account. */
export const blockedLinkText = (u) => (u?.status === "blocked" ? `${u.name} is blocked, so the link works only after you unblock the account.` : "");

/** The set-password link for a token, built from the address the admin uses (the server does not know its public address). */
export const passwordLink = (origin, token) => `${origin}/${linkHash(token)}`;

/** What is missing in the form, or "" when it can be sent. */
export function userProblem({ name, email }) {
  if (!text(name)) return "Fill in the name.";
  if (!text(email)) return "Fill in the e-mail.";
  return "";
}

/** The body for a new account: trimmed; an unknown role becomes user. */
export const newUserBody = ({ name, email, role, simple }) =>
  simple === true
    ? { name: text(name), email: text(email), role: "user", view: "simple" }
    : { name: text(name), email: text(email), role: role === "admin" ? "admin" : "user" };

/** Only the fields that differ from the account; {} when nothing changed. An e-mail that differs only in case is not a change. */
export function userChanges(u, { name, email, role }) {
  const changes = {};
  if (text(name) !== u.name) changes.name = text(name);
  if (text(email).toLowerCase() !== String(u.email).toLowerCase()) changes.email = text(email);
  if (ROLES.includes(role) && role !== u.role) changes.role = role;
  return changes;
}

/** The number of runs the server cancelled: it answers `{ queued, running, waiting }`. */
export const cancelledTotal = (c) => (typeof c === "number" ? c : (c?.queued ?? 0) + (c?.running ?? 0) + (c?.waiting ?? 0));

/** The line shown after a block. */
export const cancelledText = (name, n) => `${name} is blocked. ${n === 0 ? "No runs were cancelled." : n === 1 ? "1 run was cancelled." : `${n} runs were cancelled.`}`;

/** Copies text; false when there is no clipboard (it needs HTTPS or localhost) or the copy is refused. */
export async function copyText(clipboard, value) {
  if (!clipboard || typeof clipboard.writeText !== "function") return false;
  try {
    await clipboard.writeText(value);
    return true;
  } catch {
    return false;
  }
}

const f = (label, el) => h("label", { class: "field" }, h("span", {}, label), el);
const stack = (...nodes) => h("div", { class: "stack" }, ...nodes);
const para = (t) => h("p", { class: "flush" }, t);

/** The one-time link: a read-only field to select, a Copy button, and what the admin has to do with it. */
function linkView(link, user, page, onDone) {
  const field = h("input", { name: "link", class: "mono", readonly: true, "aria-label": "Set-password link", value: link, onFocus: (e) => e.currentTarget.select?.() });
  const note = h("p", { class: "status flush", role: "status" });
  return stack(
    para("This link works once, for 24 hours. Send it to the user yourself: the Foundry does not send it."),
    blockedLinkText(user) ? para(blockedLinkText(user)) : null,
    field,
    note,
    h("div", { class: "row" },
      h("button", { onClick: async () => {
        const copied = await copyText(page.clipboard(), link);
        note.setAttribute("role", copied ? "status" : "alert");
        note.textContent = copied ? "Copied." : "Could not copy. Select the link and copy it yourself.";
      } }, "Copy"),
      h("span", { class: "spacer" }),
      h("button", { class: "primary", onClick: onDone }, "Done")));
}

/**
 * A dialog that makes one call. `prepare()` returns a problem (text), null (close, nothing to send) or the call.
 * An error shows in the dialog and the button works again. `done(answer, { close, closed, mountIn })` may keep the dialog open.
 * Resolves with the answer once the dialog is closed and a started call has finished.
 */
function callDialog({ title, body, label, danger = false, prepare, done, fields = {}, fieldOf }) {
  let pending = null;
  let closed = false;
  const shown = modal(title, (close) => {
    const err = h("p", { class: "status bad flush", role: "alert" });
    const show = (m) => showError(err, m, { fields: Object.values(fields), field: fields[fieldOf?.(m)] });
    const content = stack();
    const btn = h("button", { class: danger ? "danger" : "primary", onClick: () => go() }, label);
    let busy = false;
    const go = () => {
      if (busy) return;
      const call = prepare();
      if (typeof call === "string") return void show(call);
      if (call === null) return close(undefined);
      busy = true;
      btn.disabled = true;
      show("");
      pending = (async () => {
        let answer;
        try {
          answer = await call();
        } catch (e) {
          busy = false;
          if (closed) return void toast(errorText(e), "error");
          show(errorText(e));
          btn.disabled = false;
          return undefined;
        }
        if (done) return void done(answer, { close, closed, mountIn: (...n) => mount(content, ...n) });
        if (!closed) close(answer);
        return answer;
      })();
    };
    mount(content, ...body, err, h("div", { class: "row" }, h("span", { class: "spacer" }), btn));
    return content;
  });
  shown.then(() => { closed = true; });
  return shown.then(() => pending);
}

function userForm(u) {
  const name = h("input", { name: "name", value: u?.name ?? "", autocomplete: "off" });
  const email = h("input", { name: "email", value: u?.email ?? "", autocomplete: "off" });
  const role = h("select", { name: "role" }, ROLES.map((r) => h("option", { value: r }, r)));
  role.value = u?.role ?? "user";
  const read = () => ({ name: name.value, email: email.value, role: role.value });
  return {
    read,
    nodes: [f("Name", name), f("E-mail", email), f("Role", role)],
    fields: { name, email, role },
    fieldOf: (m) => fieldFor(m, [[/name/i, "name"], [/e-mail/i, "email"], [/role/i, "role"]]),
  };
}

const own = (u, me) => (u.id === me ? [para("This is your own account: you are signed out at once.")] : []);

/** Shows the one-time link in the dialog; when the dialog is already closed the token is dropped. */
const showLink = (user, page, lateText) => (answer, { close, closed, mountIn }) => {
  if (closed) return toast(lateText, "error");
  mountIn(linkView(passwordLink(page.origin(), answer.token), answer.user ?? user, page, () => close(undefined)));
};

const addDialog = (_u, { page }) => {
  const form = userForm();
  const box = h("input", { type: "checkbox", name: "simple" });
  box.addEventListener("change", () => {
    if (box.checked) form.fields.role.value = "user";
    form.fields.role.disabled = box.checked;
  });
  const read = () => ({ ...form.read(), simple: box.checked });
  return callDialog({
    title: "Add user",
    body: [...form.nodes, h("label", { class: "field" }, box, h("span", {}, "Simple account — for someone who is not an engineer: the Simple view, and the guide opens after the first password"))],
    fields: form.fields,
    fieldOf: form.fieldOf,
    label: "Add user",
    prepare: () => userProblem(read()) || (() => api.addUser(newUserBody(read()))),
    done: showLink(null, page, "The link was not shown. Use New link on the account to make one."),
  });
};

const linkDialog = (u, { page }) => callDialog({
  title: `New link for ${u.name}`,
  body: [para(`Make a new set-password link for ${u.name} (${u.email}). The earlier link stops working.`), blockedLinkText(u) ? para(blockedLinkText(u)) : null],
  label: "New link",
  prepare: () => () => api.userLink(u.id),
  done: showLink(u, page, "The link was not shown. Use New link again to make one."),
});

const resetDialog = (u, { me, page }) => callDialog({
  title: `Reset password of ${u.name}?`,
  body: [
    para(`${u.name} (${u.email}) loses the password and is signed out everywhere. The dialog then shows a link to set a new one. Until it is used, ${u.name} cannot sign in.`),
    ...own(u, me)],
  label: "Reset password",
  danger: true,
  prepare: () => () => api.resetUser(u.id),
  done: showLink(u, page, "The password was reset, but the link was not shown. Use New link on the account to make one."),
});

/**
 * Takes the second factor of a person away (a lost phone). When the answer is lost the account is read again: if its second
 * factor is off now, the reset happened; else the error says what the server has.
 */
const secondFactorDialog = (u) => callDialog({
  title: `Reset the second factor of ${u.name}?`,
  body: [para(`${u.name} (${u.email}) loses the second factor and signs in with the password alone, until they turn it on again or an admin requires it. Their sessions stay.`)],
  label: "Reset second factor",
  danger: true,
  prepare: () => async () => {
    try {
      return await api.resetUserSecondFactor(u.id);
    } catch (e) {
      const fresh = await api.usersWithDeadline().then((list) => list.find((x) => x.id === u.id)).catch(() => undefined);
      if (fresh?.secondFactor === false && (e?.name === "TimeoutError" || e?.name === "AbortError" || e instanceof TypeError)) return { user: fresh };
      const state = fresh?.secondFactor === true ? " Their second factor is still on." : fresh?.secondFactor === false ? " Their second factor is off." : "";
      throw new Error(`${errorText(e)}${state}`);
    }
  },
});

const unlockDialog = (u) => callDialog({
  title: `Unlock ${u.name}?`,
  body: [para(`Remove the lock of ${u.name} (${u.email}) and its wrong tries. A short wait for the address the tries came from can remain.`)],
  label: "Unlock",
  prepare: () => () => api.unlockUser(u.id),
});

const editDialog = (u) => {
  const form = userForm(u);
  return callDialog({
    title: `Edit ${u.name}`,
    body: form.nodes,
    fields: form.fields,
    fieldOf: form.fieldOf,
    label: "Save",
    prepare: () => {
      const input = form.read();
      const problem = userProblem(input);
      if (problem) return problem;
      const changes = userChanges(u, input);
      return Object.keys(changes).length ? () => api.saveUser(u.id, changes) : null;
    },
  });
};

const blockDialog = (u, { me }) => {
  const stop = h("input", { type: "checkbox", name: "stopWork", class: "fit" });
  return callDialog({
    title: `Block ${u.name}?`,
    body: [
      para(`${u.name} (${u.email}) is signed out and cannot sign in. Their queued runs are cancelled. Running runs finish, and runs that wait for approval stay.`),
      h("label", { class: "row tight" }, stop, h("span", {}, "Also stop all their work now")),
      h("small", {}, "Also cancels their running runs and their runs that wait for approval. Workspaces are kept."),
      ...own(u, me)],
    label: "Block",
    danger: true,
    prepare: () => () => api.blockUser(u.id, stop.checked),
  });
};

const unblockDialog = (u) => callDialog({
  title: `Unblock ${u.name}?`,
  body: [para(`${u.name} can sign in again. Runs that were cancelled are not restarted.`)],
  label: "Unblock",
  prepare: () => () => api.unblockUser(u.id),
});

const deleteDialog = (u, { me }) => callDialog({
  title: `Delete ${u.name}?`,
  body: [
    para(`Delete the account ${u.name} (${u.email})? It is signed out and its queued runs are cancelled. Its stored credentials and repositories are wiped. Its runs are kept and show "deleted user". This cannot be undone.`),
    ...own(u, me)],
  label: "Delete",
  danger: true,
  prepare: () => () => api.deleteUser(u.id),
});

// ---- limits: the pure helpers are in user-limits.js ----------------------------

export { LIMIT_FIELDS, limitParts, limitsPatch, readLimits };

function limitsForm(current, hintOf) {
  const inputs = Object.fromEntries(LIMIT_FIELDS.map(({ key }) => [key, h("input", { name: key, inputmode: "decimal", autocomplete: "off", value: current?.[key] === undefined ? "" : String(current[key]), placeholder: hintOf(key) })]));
  return {
    nodes: LIMIT_FIELDS.map(({ key, label }) => f(label, inputs[key])),
    fields: inputs,
    fieldOf: (m) => LIMIT_FIELDS.find(({ key, label }) => m.includes(key) || m.startsWith(label.replace(" (USD)", "")))?.key,
    read: () => readLimits(Object.fromEntries(LIMIT_FIELDS.map(({ key }) => [key, inputs[key].value]))),
  };
}

const limitsPrepare = (form, current, save) => () => {
  const r = form.read();
  if (r.problem) return r.problem;
  const patch = limitsPatch(current, r.values);
  return Object.keys(patch).length ? () => save(patch) : null;
};

const limitsDialog = (u, { limits }) => {
  const current = limits?.users?.[u.id] ?? {};
  const defaults = limits?.defaults ?? {};
  const form = limitsForm(current, (k) => (defaults[k] === undefined ? "default: no limit" : `default: ${defaults[k]}`));
  return callDialog({
    title: `Limits of ${u.name}`,
    body: [para("Leave a field empty to use the default."), ...form.nodes],
    fields: form.fields,
    fieldOf: form.fieldOf,
    label: "Save",
    prepare: limitsPrepare(form, current, (patch) => api.saveUserLimits(u.id, patch)),
  });
};

const defaultLimitsDialog = (_u, { limits }) => {
  const current = limits?.defaults ?? {};
  const form = limitsForm(current, () => "no limit");
  return callDialog({
    title: "Default limits",
    body: [para("These apply to every account, admins too, unless the account has its own. Empty means no limit. All three are enforced; the daily budget needs cost limits to be on in Settings."), ...form.nodes],
    fields: form.fields,
    fieldOf: form.fieldOf,
    label: "Save",
    prepare: limitsPrepare(form, current, (patch) => api.saveDefaultLimits(patch)),
  });
};

/** The lines of the app-repositories box as a list: trimmed, empty lines dropped. */
export const appReposBody = (text) => String(text ?? "").split("\n").map((l) => l.trim()).filter(Boolean);

const appReposDialog = (u, { repos }) => {
  const area = h("textarea", { name: "appRepos", class: "mono full", rows: 8, "aria-label": "App repositories, one per line" });
  area.value = repos.join("\n");
  return callDialog({
    title: `App repositories of ${u.name}`,
    body: [
      para(`Repositories ${u.name} may connect with the GitHub App. One per line: owner/name, or owner/* for all repositories of an owner. An empty list allows none. Connections that exist already keep working.`),
      ...(u.role === "admin" ? [para("An admin is not limited; the list counts only if the account becomes a user.")] : []),
      area],
    fields: { area },
    fieldOf: () => "area",
    label: "Save",
    prepare: () => () => api.setUserAppRepos(u.id, appReposBody(area.value)),
  });
};

export const DIALOGS = { app: appReposDialog, edit: editDialog, limits: limitsDialog, link: linkDialog, reset: resetDialog, "second-factor": secondFactorDialog, unlock: unlockDialog, block: blockDialog, unblock: unblockDialog, delete: deleteDialog };
export const LABELS = { edit: "Edit", limits: "Limits", app: "App repositories", link: "New link", reset: "Reset password", "second-factor": "Reset second factor", unlock: "Unlock", block: "Block", unblock: "Unblock", view: "View as user", delete: "Delete" };

// Each load gets a number; an answer that is not the newest load, or that arrives after the person left the page, is dropped.
let generation = 0;
const onPage = () => {
  if (typeof location === "undefined") return true;
  try {
    // the list only: "#/users/<id>" is the page of one account
    return decodeURIComponent(location.hash.split("?")[0].split("/")[1] ?? "") === "users" && location.hash.split("?")[0].split("/").length === 2;
  } catch {
    return false;
  }
};

/** The limits of one account as cell content: its own values marked, the defaults muted. `limits` null means the store could not be read. */
export function limitsCell(limits, id) {
  if (limits === null) return h("span", { class: "muted" }, "not available");
  const parts = limitParts(limits, id);
  if (!parts.length) return h("span", { class: "muted" }, "no limits");
  return parts.map((p, i) => [
    i ? " · " : null,
    p.override ? h("strong", { title: "Set for this account" }, `${p.text} (own)`) : h("span", { class: "muted", title: "Default" }, p.text)]);
}

// A broken limits store must not take the page down: the column then says "not available".
export const loadUsers = () => Promise.all([api.users(), api.limits().catch(() => null)]);
const noticeLine = (notice) => (notice ? h("p", { class: "status ok", role: "status" }, notice.text) : null);
let reloads = 0; // the newest reload wins

/** The Users page. `me` is the signed-in account's id; `notice` ({ text }) is a line kept from the last block. `data` is a list already loaded. Returns a cleanup. */
export async function renderUsers(main, { me = "", notice, page = browserPage, data, readOnly = false, query = {}, go = defaultGo, services } = {}) {
  const simpleOnly = query?.view === "simple";
  const mine = ++generation;
  if (!data && onPage()) mount(main, pageHeader({ layout: "toolbar", title: "Users", meta: h("span", { class: "muted" }, "Who can sign in") }), loadingState("Loading users…", { rows: 5, shape: "table" }));
  const [users, limits] = data ?? await loadUsers();
  if (mine !== generation || !onPage()) return () => {};
  const at = Date.now();
  const note = h("div", {}, noticeLine(notice));
  // The list stays when the reload fails: a note says how old it is, and the notice of the last action is kept.
  const reload = async (next) => {
    const my = ++reloads;
    let fresh;
    try {
      fresh = await loadUsers();
    } catch {
      if (my === reloads && mine === generation && onPage()) mount(note, noticeLine(next), staleNote(at, { failed: true, onRetry: () => reload(next) }));
      return;
    }
    if (my === reloads && mine === generation && onPage()) await renderUsers(main, { me, notice: next, page, data: fresh, readOnly, query, go, services });
  };

  const add = async () => {
    await addDialog(null, { page });
    reload().catch(showUnexpected);
  };
  const defaultLimits = async () => {
    const answer = await defaultLimitsDialog(null, { limits });
    if (answer) toast("Saved");
    reload().catch(showUnexpected);
  };
  // The name opens the account's page, where all actions are. The shared table is drawn without `onRowOpen`, so the link stays a link.
  const columns = [
    { key: "name", label: "Name", cell: (u) => [h("a", { href: `#/users/${encodeURIComponent(u.id)}` }, u.name), u.id === me ? h("span", { class: "muted" }, " (you)") : null] },
    { key: "email", label: "E-mail", cell: (u) => h("span", { class: "mono" }, u.email) },
    { key: "role", label: "Role" },
    { key: "view", label: "View", cell: (u) => (isSimple(u) ? statusPill("accent", "Simple") : h("span", { class: "muted" }, VIEW_TEXT[u.view] ?? "")) },
    { key: "status", label: "Status", cell: (u) => userStatusPill(u) },
    { key: "lastSignIn", label: "Last sign-in", cell: (u) => h("span", { class: "muted" }, lastSignInText(u)) },
    { key: "runs", label: "Runs", cell: (u) => h("span", { class: "mono" }, String(u.runs ?? 0)) },
    { key: "limits", label: "Limits", cell: (u) => h("span", {}, limitsCell(limits, u.id)) },
    { key: "secondFactor", label: "Second factor", cell: (u) => (u.secondFactor === true ? "on" : u.secondFactor === null ? h("span", { class: "muted" }, "not available") : "") },
  ];
  const shown = simpleOnly ? users.filter(isSimple) : users;
  const toggle = () => {
    go(simpleOnly ? "#/users" : "#/users?view=simple");
    renderUsers(main, { me, notice, page, data: [users, limits], readOnly, query: simpleOnly ? {} : { view: "simple" }, go, services }).catch(showUnexpected);
  };
  const filter = h("label", { class: "field-inline" }, h("input", { type: "checkbox", name: "simpleOnly", checked: simpleOnly, onChange: toggle }), " Only Simple accounts");
  const box = h("div", {});
  const serviceBox = services ? h("section", { class: "stack", "aria-label": "Service accounts" }) : null;
  mount(main,
    pageHeader({ layout: "toolbar", title: "Users", meta: h("span", { class: "muted" }, "Who can sign in"),
      actions: [h("span", { class: "spacer" }), filter,
        ...(readOnly ? [] : [" ", requireSecondFactorBox(), " ", h("button", { disabled: limits === null, onClick: defaultLimits }, "Default limits"), " ",
          h("button", { class: "primary", onClick: add }, "+ Add user")])] }),
    note,
    users.length === 0 ? (readOnly ? emptyState("No users yet.") : emptyState("No users yet.", { label: "+ Add user", onClick: add }))
      : simpleOnly && shown.length === 0 ? emptyState("No account uses the Simple view.")
      : table({ caption: "Users", hideCaption: true, columns, rows: shown, class: "table-box" }),
    simpleOnly && shown.length > 0 ? box : null,
    serviceBox);
  if (simpleOnly && shown.length > 0) renderSimpleProjects(box, shown, { readOnly, live: () => mine === generation && onPage() });
  // the "Service accounts" section (#866) loads its own list; `services` is `renderServiceAccounts`, passed by the app
  const stopServices = services ? services(serviceBox, { readOnly }) : undefined;
  return () => {
    generation++;
    Promise.resolve(stopServices).then((stop) => stop?.()).catch(showUnexpected);
  };
}
