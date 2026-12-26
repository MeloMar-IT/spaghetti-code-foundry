import { api, setCsrf } from "./api.js";
import { h, modal, mount, showError, toast } from "./dom.js";
import { mountAccountSettings } from "./metrics-sharing.js";
import { mountMailNotify } from "./mail-notify.js";
import { mountSecondFactor, renderCodeStep } from "./second-factor.js";
import { appearanceButton, initPrefs } from "./prefs.js";
import { splitHash } from "./ia.js";
import { displayOf, displayPath, mountBusySwitch, mountViewSwitch, viewOf } from "./view-mode.js";

const PASSWORD_MIN = 12;

/** The line under the sign-in form. */
export const FORGOT_TEXT = "Forgot your password? Ask an admin for a new set-password link.";

/** The answer of the forgot-password form (the same for every address). */
export const FORGOT_SENT = "If an account exists, a link was sent.";

/** The sign-in form while an identity provider is in charge: only the emergency local admin uses it. */
export const PROVIDER_NOTE = "Sign-in goes through your account system. This form is only for the emergency local admin.";
export const EMERGENCY_HEADING = "Emergency sign-in (local admin)";
export const IDENTITY_DOWN_TEXT = "The account system is not answering right now. Try again in a moment; the emergency local admin can sign in below.";

/** The link of a provider that signs in at another site (#1706); it only starts the sign-in, the page never redirects by itself. */
export const PROVIDER_LINK_TEXT = "Sign in with your company account";

/** Shown on the sign-in form while a directory session cannot be rechecked (#1708): local accounts still sign in. */
export const DIRECTORY_DOWN_TEXT = "The directory is not answering right now. Try again in a moment; local accounts can sign in below.";

/** The label of the first field of the sign-in form: with a directory (#1708) and no identity provider, a directory user name works too. */
export const signInLabel = (session) => (session?.directory && !session?.identityProvider ? "E-mail or directory user name" : "E-mail");

/**
 * The texts of the sign-in form for a session answer: { heading, note, alert, forgot, reset, providerLink }. `reset`: offer Forgot
 * password by e-mail. `providerLink`: show the link to /api/identity/start.
 */
export function signInCopy(session) {
  if (!session?.identityProvider) {
    return { heading: "Sign in", note: "", alert: session?.directoryError ? DIRECTORY_DOWN_TEXT : "", forgot: true, reset: session?.passwordReset === true, providerLink: false };
  }
  return {
    heading: EMERGENCY_HEADING,
    note: PROVIDER_NOTE,
    alert: session.identityError ? IDENTITY_DOWN_TEXT : "",
    forgot: false,
    reset: false,
    providerLink: session.identitySignIn === true,
  };
}

/** Sends the forgot-password form. Returns { sent: true } or { text } to show; a 404 (not set up) shows the ask-an-admin line. */
export async function submitForgot(a, email) {
  const address = String(email ?? "").trim();
  if (!address) return { text: "Fill in your e-mail." };
  try {
    await a.forgotPassword(address);
    return { sent: true };
  } catch (e) {
    return { text: e?.status === 404 ? FORGOT_TEXT : errorText(e) };
  }
}

/** The Forgot password form. `back` draws the sign-in form again. */
function renderForgotForm(a, back) {
  const email = h("input", { name: "email", type: "text", autocomplete: "username", required: true });
  const error = h("p", { class: "status bad", role: "alert" });
  const done = h("p", { class: "status", role: "status" });
  const button = h("button", { type: "submit", class: "primary" }, "Send link");
  const onSubmit = async (e) => {
    e.preventDefault();
    button.disabled = true;
    const r = await submitForgot(a, email.value);
    if (r.sent) {
      showError(error, "");
      done.textContent = FORGOT_SENT;
    } else {
      done.textContent = "";
      showError(error, r.text, { fields: [email], field: email });
    }
    button.disabled = false;
  };
  const form = h(
    "form",
    { class: "card auth-card", onSubmit },
    h("h2", {}, "Forgot password"),
    h("p", { class: "muted" }, "Type your e-mail. If an account exists, we send a link to choose a new password. It works once, for 24 hours."),
    h("label", {}, "E-mail", email),
    error,
    done,
    button,
    h("button", { type: "button", class: "small", onClick: back }, "Back to sign-in"),
  );
  mount(document.getElementById("main"), form);
}

const LINK_PREFIX = "#/set-password/";

/** The token in a set-password link (`#/set-password/<token>`), or null for any other hash. */
export function linkToken(hash) {
  const m = /^#\/set-password\/([A-Za-z0-9_-]+)$/.exec(typeof hash === "string" ? hash : "");
  return m ? m[1] : null;
}

/** The hash of a set-password link for a token. */
export const linkHash = (token) => LINK_PREFIX + token;

/** Which form to show: "password" (a set-password link), "setup" (no admin yet), "signin", or null when signed in. */
export function formKind(session, hash) {
  if (linkToken(hash)) return "password";
  if (session?.user) return null;
  return session?.setupNeeded ? "setup" : "signin";
}

/** What is wrong with the input, or "" when it can be sent. v = { name, email, password, repeat }. */
export function formProblem(kind, v) {
  const text = (s) => String(s ?? "").trim();
  if (kind === "password") {
    if (String(v.password ?? "").length < PASSWORD_MIN) return `The password must be at least ${PASSWORD_MIN} characters.`;
    if (v.password !== v.repeat) return "The two passwords are not the same.";
    return "";
  }
  if (kind === "change") {
    if (!v.current) return "Type your current password.";
    if (String(v.password ?? "").length < PASSWORD_MIN) return `The password must be at least ${PASSWORD_MIN} characters.`;
    if (v.password !== v.repeat) return "The two passwords are not the same.";
    return "";
  }
  if (kind === "setup") {
    if (!text(v.name) || !text(v.email)) return "Fill in your name and e-mail.";
    if (String(v.password ?? "").length < PASSWORD_MIN) return `The password must be at least ${PASSWORD_MIN} characters.`;
    if (v.password !== v.repeat) return "The two passwords are not the same.";
    return "";
  }
  if (!text(v.email) || !v.password) return "Fill in your e-mail and password.";
  return "";
}

/** Which field a form problem is about: "name", "email", "password", "repeat", "current", or "" when none. */
export function errorField(kind, v, message) {
  const m = String(message ?? "");
  if (/current password/i.test(m)) return "current";
  if (/not the same/.test(m)) return "repeat";
  if (m === "Fill in your name and e-mail.") return String(v?.name ?? "").trim() ? "email" : "name";
  if (m === "Fill in your e-mail and password.") return String(v?.email ?? "").trim() ? "password" : "email";
  if (/wrong e-mail or password/.test(m)) return "";
  if (/e-mail/i.test(m)) return "email";
  if (/\bname\b/i.test(m)) return "name";
  if (/password/i.test(m)) return "password";
  return "";
}

/** The text to show for a failed call. */
export function errorText(e) {
  return e instanceof TypeError ? "Could not reach the server." : e?.message || "Something went wrong.";
}

/** Sends the form. Returns "" on success, else the text to show. Nothing is sent while the input has a problem. */
export async function submitForm(a, kind, v, out = {}) {
  const problem = formProblem(kind, v);
  if (problem) return problem;
  try {
    if (kind === "password") out.reply = await a.setPassword(v.token, v.password);
    else if (kind === "change") await a.changePassword(v.current, v.password);
    else if (kind === "setup") await a.setup(v.name.trim(), v.email.trim(), v.password);
    else out.reply = await a.signIn(v.email.trim(), v.password);
    return "";
  } catch (e) {
    return errorText(e);
  }
}

/**
 * The Change password dialog. A server error shows in the dialog and it stays open; on success it closes with a toast.
 * Resolves true after a change, else false.
 */
export function changePasswordDialog(a = api) {
  return modal("Change password", (close) => {
    const input = (name, label, autocomplete) => ({ name, el: h("input", { name, type: "password", autocomplete }), label });
    const fields = [input("current", "Current password", "current-password"), input("password", "New password", "new-password"), input("repeat", "Repeat new password", "new-password")];
    const error = h("p", { class: "status bad", role: "alert" });
    const button = h("button", { type: "submit", class: "primary" }, "Change password");
    const onSubmit = async (e) => {
      e.preventDefault();
      button.disabled = true;
      const values = Object.fromEntries(fields.map((f) => [f.name, f.el.value]));
      const problem = await submitForm(a, "change", values);
      if (problem) {
        showError(error, problem, { fields: fields.map((f) => f.el), field: fields.find((f) => f.name === errorField("change", values, problem))?.el });
        button.disabled = false;
        return;
      }
      toast("Password changed. Your other sessions are signed out.");
      close(true);
    };
    return h("form", { onSubmit },
      h("p", { class: "muted" }, `At least ${PASSWORD_MIN} characters. Your other sessions are signed out.`),
      fields.map((f) => h("label", {}, f.label, f.el)),
      error,
      button);
  }).then((v) => v === true);
}

/** Signs out. Returns "" (after calling reload) on success, else the text to show. */
export async function signOut(a, reload) {
  try {
    await a.signOut();
  } catch (e) {
    return errorText(e);
  }
  reload();
  return "";
}

/** The address bar and its changes; a test passes a fake. Safe where there is no browser. */
const browserPage = {
  hash: () => (typeof location === "undefined" ? "" : location.hash),
  clearHash: () => history.replaceState(null, "", location.pathname + location.search),
  setHash: (h) => history.replaceState(null, "", location.pathname + location.search + h),
  onHashChange: (fn) => typeof window !== "undefined" && window.addEventListener("hashchange", fn),
};

/** `state.kind` is the form shown now; `onPasswordSet` draws the sign-in form after a link was used. */
function renderForm(a, kind, reload, { state, page, token, note, session } = {}) {
  const setup = kind === "setup";
  const copy = kind === "signin" ? signInCopy(session) : null;
  const choose = kind === "password";
  const input = (name, label, type, autocomplete) => ({
    name,
    el: h("input", { name, type, autocomplete, required: true }),
    label,
  });
  const fields = choose
    ? [input("password", "New password", "password", "new-password"), input("repeat", "Repeat password", "password", "new-password")]
    : [
        ...(setup ? [input("name", "Name", "text", "name")] : []),
        input("email", kind === "signin" ? signInLabel(session) : "E-mail", setup ? "email" : "text", "username"),
        input("password", "Password", "password", setup ? "new-password" : "current-password"),
        ...(setup ? [input("repeat", "Repeat password", "password", "new-password")] : []),
      ];
  const error = h("p", { class: "status bad", role: "alert" });
  const button = h("button", { type: "submit", class: "primary" }, choose ? "Set password" : setup ? "Create account" : "Sign in");
  const onSubmit = async (e) => {
    e.preventDefault();
    button.disabled = true;
    const values = Object.fromEntries(fields.map((f) => [f.name, f.el.value]));
    const out = {};
    const problem = await submitForm(a, kind, choose ? { ...values, token } : values, out);
    if (!problem && choose) {
      state.kind = "signin";
      // is an identity provider in charge now? An unknown answer shows the plain form
      const s = await a.session().catch(() => ({}));
      const own = !s?.identityProvider;
      // an invited Simple account: signing in then opens the Get started guide
      if (out.reply?.guide === true && page.setHash) {
        page.setHash("#/start-guide");
        return renderForm(a, "signin", reload, { state, page, session: s, note: own ? "Your password is set. Sign in with it to start the guide." : "" });
      }
      page.clearHash();
      return renderForm(a, "signin", reload, { state, page, session: s, note: own ? "Your password is set. Sign in with it." : "" });
    }
    // the password was right and the account has a second factor (or must set one up): no session yet, the code comes next
    if (!problem && kind === "signin" && out.reply?.secondFactor) {
      return renderCodeStep(a, out.reply, { reload, back: () => renderForm(a, "signin", reload, { state, page, session }) });
    }
    if (!problem) return reload();
    showError(error, problem, { fields: fields.map((f) => f.el), field: fields.find((f) => f.name === errorField(kind, values, problem))?.el });
    button.disabled = false;
  };
  const form = h(
    "form",
    { class: "card auth-card", onSubmit },
    h("h2", {}, choose ? "Choose your password" : setup ? "Create the admin account" : copy.heading),
    setup ? h("p", { class: "muted" }, "There is no account yet. This one will be the admin.") : null,
    choose ? h("p", { class: "muted" }, "Type the password you want to use, twice.") : null,
    copy?.note ? h("p", { class: "muted" }, copy.note) : null,
    copy?.alert ? h("p", { class: "status bad", role: "alert" }, copy.alert) : null,
    copy?.providerLink ? h("a", { class: "button primary", href: "/api/identity/start" }, PROVIDER_LINK_TEXT) : null,
    note ? h("p", { class: "muted" }, note) : null,
    fields.map((f) => h("label", {}, f.label, f.el)),
    error,
    button,
    copy?.reset
      ? h("button", { type: "button", class: "small", onClick: () => renderForgotForm(a, () => renderForm(a, "signin", reload, { state, page, session })) }, "Forgot password")
      : copy?.forgot
        ? h("p", { class: "muted" }, FORGOT_TEXT)
        : null,
  );
  mount(document.getElementById("main"), form);
}

/**
 * Resolves with the user once signed in. Otherwise it shows the sign-in (or first admin) form and never resolves:
 * a successful submit reloads the page. `a` and `reload` are arguments so tests can run this without a browser.
 */
export async function ensureSignedIn(a = api, reload = () => location.reload(), page = browserPage) {
  const token = linkToken(page.hash());
  if (token) {
    // A set-password link: no session call. Any hash change leaves the link form, except after the password is set.
    const state = { kind: "password" };
    document.body.classList.add("signed-out");
    renderForm(a, "password", reload, { state, page, token });
    page.onHashChange(() => {
      if (state.kind === "password" || linkToken(page.hash())) reload();
    });
    return new Promise(() => {});
  }
  let session;
  try {
    session = await a.session();
  } catch (e) {
    document.body.classList.add("signed-out");
    mount(document.getElementById("main"), h("div", { class: "errors", role: "alert" }, errorText(e)));
    return new Promise(() => {});
  }
  const kind = formKind(session);
  if (kind) {
    document.body.classList.add("signed-out");
    renderForm(a, kind, reload, { state: { kind }, page, session });
    page.onHashChange(() => {
      if (linkToken(page.hash())) reload();
    });
    return new Promise(() => {});
  }
  setCsrf(session.csrfToken);
  initPrefs(session.user);
  const out = h(
    "button",
    {
      class: "small",
      type: "button",
      onClick: async () => {
        const problem = await signOut(a, reload);
        if (problem) toast(problem, "error");
      },
    },
    "Sign out",
  );
  const box = document.getElementById("user");
  const change = h("button", { class: "small", type: "button", onClick: () => changePasswordDialog(a) }, "Change password");
  // an account of the identity provider has no password here
  mount(box, ...[h("span", {}, session.user.name), appearanceButton(session.user), session.user.provider === true ? null : change, out].filter(Boolean));
  box.hidden = false;
  return session.user;
}

/** True for an account with the role admin. */
export const isAdmin = (user) => user?.role === "admin";

const USER_HASH = /^#\/(home|setup|agents|help|change\/[\w-]+|start-guide|start|epics(\/[\w-]+)?|campaigns(\/[\w-]+)?|runs(\/[\w-]+)?|refinement(\/[\w-]+)?|repos(\/[\w-]+)?|plugins\/[a-z0-9-]+\/[a-z0-9-]+)$/;
// One run opened on its "What changed" tab: the same page as the run, so it is not a route of its own.
const USER_RUN_TAB = /^#\/runs\/[\w-]+\/changes$/;
// Only these pages take a query (filters, or the tools Setup check is asked about) in their address.
const USER_QUERY = /^#\/(runs|refinement|repos|setup|epics(\/[\w-]+)?)$/;

/** True when the address names no page at all: no hash, "#" or "#/". */
export const isNoHash = (hash) => !hash || hash === "#" || hash === "#/";

/** True for a hash the user display has a page for: Home, Start work, Runs, one run, My repositories, one repository, Refinement, one session. */
export const isUserHash = (hash) => {
  const text = typeof hash === "string" ? hash : "";
  const { path } = splitHash(text);
  return (USER_HASH.test(path) || USER_RUN_TAB.test(path)) && (path === text || USER_QUERY.test(path));
};

/** The hash the user display draws: the given one when it has that page, else the Runs list. */
export const userHash = (hash) => (isUserHash(hash) ? hash : "#/runs");

/** The page of the user display for a hash: { hash, section, id }, and `sub` for the tab of a run. `id` is undefined for a list. */
export function userPage(hash) {
  const to = userHash(hash);
  const [, section, id, sub] = splitHash(to).path.split("/");
  return { hash: to, section, id, ...(section === "runs" && sub ? { sub } : {}) };
}

/**
 * Where an account must go when it opened the display of another view, or "" when it is in the right place.
 * The display follows the view of the account, not its role. `display` is "admin" (the page at /) or "user" (the page at /user/).
 * A hash is kept when the user display has that page, or when an admin leaves it for a page of its own.
 * An admin on the user display stays there when `viewAs` (the id of the user to preview) is set.
 */
export function otherDisplay(user, display, hash, viewAs) {
  const admin = isAdmin(user);
  const view = viewOf(user);
  if (displayOf(view) === display) return "";
  if (admin && display === "user" && viewAs) return "";
  return displayPath(view) + (isUserHash(hash) || (admin && !isNoHash(hash)) ? hash : "");
}

/**
 * Signs in and keeps only the account that belongs on this display: resolves with it and shows the top bar links.
 * An account whose view belongs on the other display is sent there and this never resolves, so no page is drawn here.
 * `signIn`, `go` and `hash` are arguments so tests can run this without a browser.
 */
export async function enterDisplay(display, { signIn = ensureSignedIn, go = (to) => location.replace(to), hash = () => location.hash, viewAs = "", a = api } = {}) {
  const user = await signIn();
  const to = otherDisplay(user, display, hash(), viewAs);
  if (to) {
    go(to);
    return new Promise(() => {});
  }
  document.body.classList.remove("signed-out");
  if (!(viewAs && isAdmin(user))) {
    mountViewSwitch(user);
    // Account settings (#887): only for the own account, never in a preview of another one
    mountAccountSettings(document.getElementById("user"), { a });
    mountMailNotify(document.getElementById("user"), { a });
    if (user?.provider !== true) mountSecondFactor(document.getElementById("user"), { a }); // an account of the identity provider has no second factor here
  }
  if (isAdmin(user) && !viewAs) mountBusySwitch(user);
  return user;
}
