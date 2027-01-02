let csrf = "";

/** Time limits of the campaign calls (#1764): reads, the writes that only save a record, and a start that files stories. */
export const CAMPAIGN_READ_MS = 15_000;
export const CAMPAIGN_WRITE_MS = 30_000;
export const CAMPAIGN_START_MS = 600_000;
// The take-back preview: the server waits up to 30 s for run information. Stop and take-back make GitHub calls per story.
export const CAMPAIGN_PREVIEW_MS = 45_000;
export const CAMPAIGN_END_MS = 600_000;

// The version of config.yaml that each answer came from (X-Config-Version), kept by the answer object.
const configVersions = new WeakMap();
/** The version of the settings file `data` was read from, or undefined. */
export const configVersion = (data) => (data && typeof data === "object" ? configVersions.get(data) : undefined);
/** The CSRF token of the signed-in session; sent with every call that is not a GET. */
export const setCsrf = (t) => {
  csrf = t || "";
};

let keepOnAuthFail = () => false;
/**
 * `fn()` true: typed text is waiting, so a 401 does not reload the page (the call still fails). Pass null to remove it.
 * Returns a release that removes only this guard, so a page that leaves late cannot remove a newer page's guard.
 */
export const keepPage = (fn) => {
  const guard = fn || (() => false);
  keepOnAuthFail = guard;
  return () => {
    if (keepOnAuthFail === guard) keepOnAuthFail = () => false;
  };
};

export const PREVIEW_TEXT = "This is a preview. Nothing can be changed here.";
export const VIEW_ENDED_TEXT = "The view has ended.";

let viewAs = "";
let viewEnded = false;
let onViewEnded = null;
/** Starts (or, with "", stops) the read-only preview of one user's display. `onEnded` runs once, when the server refuses the view. */
export const setViewAs = (id, onEnded) => {
  viewAs = id || "";
  viewEnded = false;
  onViewEnded = onEnded || null;
};

/** The URL with `as=<id>` while a preview runs; `?` or `&` as the URL needs. */
export const withAs = (url) => (viewAs ? `${url}${url.includes("?") ? "&" : "?"}as=${encodeURIComponent(viewAs)}` : url);

/**
 * `stay`: a 401 does not reload the page (a typing save must not throw the typed text away).
 * `plain`: a call about the admin's own session or the view itself: no `as=`, allowed in a preview.
 * In a preview every other call is a GET with `as=`, and anything else throws before `fetch`.
 * A 403 there means the view has ended: the user display only makes calls the server allows a user, so no other 403 can happen.
 */
async function req(method, url, body, stay = false, plain = false, extra = undefined, signal = undefined) {
  const preview = Boolean(viewAs) && !plain;
  if (preview && method !== "GET") throw Object.assign(new Error(PREVIEW_TEXT), { preview: true });
  if (preview && viewEnded) throw Object.assign(new Error(VIEW_ENDED_TEXT), { status: 403 });
  if (preview) url = withAs(url);
  const headers = body ? { "content-type": "application/json" } : {};
  if (method !== "GET" && csrf) headers["x-csrf-token"] = csrf;
  if (extra) Object.assign(headers, extra);
  const r = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined, signal });
  // a body that is not JSON counts as empty; a time limit that passes while it is read is still an error
  const data = await r.json().catch((e) => {
    if (e?.name === "TimeoutError" || e?.name === "AbortError") throw e;
    // a cut-off body is not an empty one: only a JSON parse error counts as "not JSON"
    if (!(e instanceof SyntaxError)) throw e;
    return {};
  });
  const v = r.headers?.get?.("x-config-version");
  if (r.ok && v && data && typeof data === "object") configVersions.set(data, v);
  // the session ended (expired, revoked, password changed): start again at the sign-in page
  if (r.status === 401 && !stay && !keepOnAuthFail() && !url.startsWith("/api/session")) location.reload();
  if (preview && r.status === 403 && !viewEnded) {
    viewEnded = true;
    onViewEnded?.();
  }
  if (!r.ok) throw Object.assign(new Error(data.error || `${r.status} ${r.statusText}`), { status: r.status, data });
  return data;
}

const enc = encodeURIComponent;

/** How long the access report may take to arrive, its body included; a stalled server must not hold the page. */
export const ACCESS_REPORT_TIMEOUT_MS = 30000;

/** How long a call about the view may take; a stalled server must not hold the page. */
export const VIEW_TIMEOUT_MS = 10000;

/** How long a second-factor call may take (#1704). After a timeout the screen reads the state from the server again. */
export const SECOND_FACTOR_TIMEOUT_MS = 15000;
const sfSignal = () => AbortSignal.timeout(SECOND_FACTOR_TIMEOUT_MS);

/** How long making a project from a starter may take (the git copy and the connection test). */
export const START_TIMEOUT_MS = 180000;
/** How long a read or save of the guide's place may take: a stalled one must not hold the guide's buttons. */
export const PROGRESS_TIMEOUT_MS = 15000;
/** How long a call about the SonarQube token may take: a wait for the lock and three Keychain calls of 10 s each. */
export const SONAR_TIMEOUT_MS = 45000;
/** How long a call about the Copilot token may take: a wait for the lock and the secret store calls. */
export const COPILOT_TOKEN_TIMEOUT_MS = 45000;
/** How long a call about the deploy token may take: a wait for the lock and the secret store calls. */
export const DEPLOY_TOKEN_TIMEOUT_MS = 45000;
/**
 * How long the test e-mail call may take: up to 14 SMTP waits of 30 s (src/mail/smtp.ts SMTP_MAX_WAITS), and room for the
 * lock and the Keychain. After it the panel says "Not confirmed" and the button works again.
 */
export const MAIL_TEST_TIMEOUT_MS = 480000;
/** How long the preview of a watcher change may take. */
export const PREVIEW_TIMEOUT_MS = 15000;

/** The url with `?reason=` when a reason is given (a blank one is not sent). */
const withReason = (url, reason) => (reason?.trim() ? `${url}?reason=${enc(reason.trim())}` : url);

const previewHeader = (shown) => (shown ? { "x-watcher-preview": shown } : undefined);

/** How long a save of a watcher may take. */
export const SAVE_TIMEOUT_MS = 15000;
/** How long loading the stored credentials may take. */
export const CREDENTIALS_TIMEOUT_MS = 15000;
export const CREDENTIALS_LATE_TEXT = "The credentials did not load in time.";
/** The review of a watcher may include one model call of up to 120 s. */
export const REVIEW_TIMEOUT_MS = 150000;
/** The words when a save's answer is late: the save may have been written, so the watcher is looked at again. */
export const SAVE_LATE_TEXT = "The save did not finish in time. It may have been saved: look at the watcher, then save again.";

/**
 * True when the time limit `limit` has passed and the call failed because of it. A limit that passes after the headers
 * came makes the body read fail with an AbortError, so the limit's own state decides, not the error name alone.
 */
const timedOut = (e, limit) => limit.aborted && (e?.name === "TimeoutError" || e?.name === "AbortError");

/** How long the Environments section of a run may take (#1851): the GitHub read of the repository (30 s), an ancestry check (a 10 s wait and a 10 s git run), and room. */
export const RUN_ENVIRONMENTS_TIMEOUT_MS = 60000;
/** The words when that read is late; the section shows them with Retry. */
export const RUN_ENVIRONMENTS_LATE_TEXT = "The environments did not load in time. Try again.";

/** Reads the environments of a run with a time limit that covers the headers and the body. */
async function runEnvironmentsRead(id) {
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(new DOMException("the environments took too long", "TimeoutError")), RUN_ENVIRONMENTS_TIMEOUT_MS);
  try {
    return await req("GET", `/api/runs/${enc(id)}/environments`, undefined, false, false, undefined, limit.signal);
  } catch (e) {
    if (timedOut(e, limit.signal)) throw new Error(RUN_ENVIRONMENTS_LATE_TEXT);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** How long the Security gate list or an accept may take (#1897). The server waits at most 500 ms for its lock. */
export const SECURITY_GATE_TIMEOUT_MS = 15000;
/** The words when an accept's answer is late: the accept may have been stored, so the list is loaded again. */
export const SECURITY_ACCEPT_LATE_TEXT = "The accept did not finish in time. It may have been stored: the list is loaded again.";
export const SECURITY_GATE_LATE_TEXT = "The security gate did not load in time.";

/** One call of the Security gate section with a time limit that covers the headers and the body; the timer is cleared on every path. */
async function securityGateCall(method, url, body, lateText, late) {
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(new DOMException("the security gate call took too long", "TimeoutError")), SECURITY_GATE_TIMEOUT_MS);
  try {
    return await req(method, url, body, false, false, undefined, limit.signal);
  } catch (e) {
    if (timedOut(e, limit.signal)) throw Object.assign(new Error(lateText), late ? { late: true } : {});
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

const securityGateRead = (id) => securityGateCall("GET", `/api/runs/${enc(id)}/security-gate`, undefined, SECURITY_GATE_LATE_TEXT, false);
const securityAccept = (id, fingerprint, commit, reason) =>
  securityGateCall("POST", `/api/runs/${enc(id)}/security-gate/accept`, { fingerprint, commit, reason }, SECURITY_ACCEPT_LATE_TEXT, true);

/** A save with a time limit. A late answer says so (`late: true`), because the server may have written the change anyway. */
async function watcherSave(method, url, body, shown) {
  const limit = AbortSignal.timeout(SAVE_TIMEOUT_MS);
  try {
    return await req(method, url, body, false, false, previewHeader(shown), limit);
  } catch (e) {
    if (timedOut(e, limit)) throw Object.assign(new Error(SAVE_LATE_TEXT), { late: true });
    throw e;
  }
}

/** Reads a repository's watchers with a time limit: the guide reads them again after a late add, and must not wait for ever. */
async function watcherRead(url) {
  const limit = AbortSignal.timeout(SAVE_TIMEOUT_MS);
  try {
    return await req("GET", url, undefined, false, false, undefined, limit);
  } catch (e) {
    if (timedOut(e, limit)) throw new Error("The watchers did not load in time. Try again.");
    throw e;
  }
}

/** A preview holds the dialog's buttons, so it has a time limit. */
async function watcherPreview(url, body) {
  let p;
  try {
    p = await req("POST", url, body, false, false, undefined, AbortSignal.timeout(PREVIEW_TIMEOUT_MS));
  } catch (e) {
    if (e?.name !== "TimeoutError") throw e;
    p = undefined;
  }
  // a limit that passes while the answer is read leaves an empty answer
  if (typeof p?.ok !== "boolean") throw new Error("The preview did not come. Try again.");
  return p;
}

/** How long a read or save of the coder and the reviewer may take: the setup check and the provider probes come first. */
export const ROLES_TIMEOUT_MS = 60000;
/** The words when a save of the coder and the reviewer is late: it may have been written, so the page is loaded again first. */
export const ROLES_LATE_TEXT = "The save did not finish in time. It may have been saved: reload the page, then save again.";

/** A save of the roles with a time limit and the config version of the answer `from`, so a stale save is refused (409). */
async function rolesSave(url, change, from) {
  const v = from ? configVersions.get(from) : undefined;
  try {
    return await req("PUT", url, change, false, false, v ? { "x-config-version": v } : undefined, AbortSignal.timeout(ROLES_TIMEOUT_MS));
  } catch (e) {
    if (e?.name === "TimeoutError") throw new Error(ROLES_LATE_TEXT);
    throw e;
  }
}

/** The audit filters as a query: only the ones that are set, in the order user, action, client, from, to. "" for none. */
const auditQuery = (f = {}) => {
  const q = ["user", "action", "client", "from", "to"].filter((k) => f[k]).map((k) => `${k}=${enc(f[k])}`).join("&");
  return q ? `?${q}` : "";
};

export const api = {
  session: () => req("GET", "/api/session", undefined, false, true),
  signIn: (email, password) => req("POST", "/api/session", { email, password }),
  setPassword: (token, password) => req("POST", "/api/set-password", { token, password }),
  forgotPassword: (email) => req("POST", "/api/forgot-password", { email }),
  changePassword: (current, password) => req("POST", "/api/password", { current, password }),
  // the second factor (#1704): the code step of a sign-in, the own account's dialog and the two admin calls; each has a deadline
  signInCode: (challenge, code) => req("POST", "/api/session/second-factor", { challenge, code }, true, true, undefined, sfSignal()),
  secondFactor: () => req("GET", "/api/account/second-factor", undefined, false, true, undefined, sfSignal()),
  startSecondFactor: () => req("POST", "/api/account/second-factor", {}, false, true, undefined, sfSignal()),
  confirmSecondFactor: (code) => req("POST", "/api/account/second-factor/confirm", { code }, false, true, undefined, sfSignal()),
  secondFactorOff: (code) => req("POST", "/api/account/second-factor/off", { code }, false, true, undefined, sfSignal()),
  newRecoveryCodes: () => req("POST", "/api/account/second-factor/recovery-codes", {}, false, true, undefined, sfSignal()),
  // the reads that check on a call whose answer was lost (#1704): bounded like the calls above
  sessionWithDeadline: () => req("GET", "/api/session", undefined, false, true, undefined, sfSignal()),
  usersWithDeadline: () => req("GET", "/api/users", undefined, false, false, undefined, sfSignal()),
  resetUserSecondFactor: (id) => req("DELETE", `/api/users/${enc(id)}/second-factor`, undefined, false, false, undefined, sfSignal()),
  setSecondFactorRequired: (required) => req("PUT", "/api/users/second-factor-required", { required }, false, false, undefined, sfSignal()),
  myView: () => req("GET", "/api/me/view", undefined, false, false, undefined, AbortSignal.timeout(VIEW_TIMEOUT_MS)),
  setView: (view) => req("PUT", "/api/me/view", { view }, false, false, undefined, AbortSignal.timeout(VIEW_TIMEOUT_MS)),
  // the caller's own sharing answer (#887); never in a preview of another account (the server refuses it, and that 403 would end the view)
  metricsSharing: () => (viewAs ? Promise.reject(Object.assign(new Error(PREVIEW_TEXT), { preview: true })) : req("GET", "/api/account/metrics-sharing", undefined, false, false, undefined, AbortSignal.timeout(VIEW_TIMEOUT_MS))),
  // what the shared metrics would send and sent last (#888); like metricsSharing, never in a preview of another account
  metricsSharePreview: () => (viewAs ? Promise.reject(Object.assign(new Error(PREVIEW_TEXT), { preview: true })) : req("GET", "/api/account/metrics-sharing/preview")),
  // the caller's own e-mail switches (#1375); never in a preview of another account (the server refuses it)
  mailNotify: () => (viewAs ? Promise.reject(Object.assign(new Error(PREVIEW_TEXT), { preview: true })) : req("GET", "/api/account/mail-notifications", undefined, false, false, undefined, AbortSignal.timeout(VIEW_TIMEOUT_MS))),
  setMailNotify: (change) => req("PUT", "/api/account/mail-notifications", change, false, false, undefined, AbortSignal.timeout(VIEW_TIMEOUT_MS)),
  setMetricsSharing: (answer) => req("PUT", "/api/account/metrics-sharing", { answer }, false, false, undefined, AbortSignal.timeout(VIEW_TIMEOUT_MS)),
  signOut: () => req("DELETE", "/api/session", undefined, false, true),
  startViewAs: (userId) => req("POST", "/api/admin/view-as", { userId }, false, true),
  stopViewAs: () => req("DELETE", "/api/admin/view-as", undefined, false, true),
  setup: (name, email, password) => req("POST", "/api/setup", { name, email, password }),
  info: () => req("GET", "/api/info"),
  flows: (published) => req("GET", published ? "/api/flows?published=1" : "/api/flows"),
  flow: (name) => req("GET", `/api/flows/${enc(name)}`),
  saveFlow: (name, yaml, scope) => req("PUT", `/api/flows/${enc(name)}`, { yaml, scope }),
  deleteFlow: (name) => req("DELETE", `/api/flows/${enc(name)}`),
  blocks: () => req("GET", "/api/blocks"),
  saveBlock: (id, yaml, scope) => req("PUT", `/api/blocks/${enc(id)}`, { yaml, scope }),
  deleteBlock: (id) => req("DELETE", `/api/blocks/${enc(id)}`),
  validate: (yaml) => req("POST", "/api/validate", { yaml }),
  generate: (request, current) => req("POST", "/api/generate", { request, current }),
  /** `params` is an owner id (a string) or an object of query parameters (q, repo, flow, status, since, owner, archived: "1"). */
  runs: (params) => {
    const p = typeof params === "string" ? { owner: params } : params ?? {};
    const text = ["q", "repo", "flow", "status", "since", "owner", "archived"].filter((k) => typeof p[k] === "string" && p[k]).map((k) => `${k}=${enc(p[k])}`).join("&");
    return req("GET", text ? `/api/runs?${text}` : "/api/runs");
  },
  archiveRun: (id) => req("POST", `/api/runs/${enc(id)}/archive`, {}),
  unarchiveRun: (id) => req("POST", `/api/runs/${enc(id)}/unarchive`, {}),
  runFilters: () => req("GET", "/api/run-filters"),
  /** The runs with one status (the server applies the filter before its cap of 200 runs). */
  runsWithStatus: (status) => req("GET", `/api/runs?status=${enc(status)}`),
  runOwners: () => req("GET", "/api/run-owners"),
  run: (id) => req("GET", `/api/runs/${enc(id)}`),
  startRun: (body) => req("POST", "/api/runs", body),
  cancelRun: (id) => req("POST", `/api/runs/${enc(id)}/cancel`, {}),
  notNowRun: (id) => req("POST", `/api/runs/${enc(id)}/not-now`, {}),
  resumeRun: (id, from) => req("POST", `/api/runs/${enc(id)}/resume`, { from }),
  issueLimit: (id) => req("GET", `/api/runs/${enc(id)}/issue-limit`),
  setIssueLimit: (id, usd) => req("PUT", `/api/runs/${enc(id)}/issue-limit`, { limitUsd: usd }),
  approveRun: (id, note) => req("POST", `/api/runs/${enc(id)}/approve`, { note }),
  rejectRun: (id, note) => req("POST", `/api/runs/${enc(id)}/reject`, { note }),
  addCheck: (id, t, e, rev) => req("POST", `/api/runs/${enc(id)}/checks/add`, { try: t, expect: e, ...(rev ? { rev } : {}) }),
  markCheck: (id, check, mark, rev) => req("POST", `/api/runs/${enc(id)}/checks`, { check, mark, ...(rev ? { rev } : {}) }),
  answerRun: (id, text) => req("POST", `/api/runs/${enc(id)}/answer`, { text }),
  transcript: (id, n) => req("GET", `/api/runs/${enc(id)}/transcript/${n}`),
  diff: (id) => req("GET", `/api/runs/${enc(id)}/diff`),
  evidence: (id) => req("GET", `/api/runs/${enc(id)}/evidence`),
  context: (id) => req("GET", `/api/runs/${enc(id)}/context`),
  runTestTimes: (id) =>req("GET", `/api/runs/${enc(id)}/test-times`),
  securityGate: (id) => securityGateRead(id),
  securityReport: (id) => req("GET", `/api/runs/${enc(id)}/security-report`),
  acceptSecurityFinding: (id, fingerprint, commit, reason) => securityAccept(id, fingerprint, commit, reason),
  runEnvironments: (id) => runEnvironmentsRead(id),
  repos: () => req("GET", "/api/repos"),
  productFaults: (repo) => req("GET", `/api/product-faults?repo=${enc(repo)}`),
  productFault: (id) => req("GET", `/api/product-faults/${enc(id)}`),
  productFaultHotfix: (id, action) => req("POST", `/api/product-faults/${enc(id)}/hotfix`, { action }),
  epics: (id) => req("GET", `/api/repos/${enc(id)}/epics`),
  safePoints: (id) => req("GET", `/api/repos/${enc(id)}/safe-points`),
  repoCi: (id) => req("GET", `/api/repos/${enc(id)}/ci`),
  repoEnvironments: (id, issues) => req("GET", `/api/repos/${enc(id)}/environments${Array.isArray(issues) && issues.length ? `?issues=${issues.map((n) => enc(String(n))).join(",")}` : ""}`),
  deployEnvironment: (id, env, ref, dryRun) => req("POST", `/api/repos/${enc(id)}/environments/${enc(env)}/deploy`, dryRun ? { ref, dryRun: true } : { ref }),
  repoDeploys: (id) => req("GET", `/api/repos/${enc(id)}/deploys`),
  // the rollback proposal after a deploy (#1793): `deploymentId` is the earlier deploy the proposal names
  rollbackEnvironment: (id, env, deploymentId) => req("POST", `/api/repos/${enc(id)}/environments/${enc(env)}/rollback`, { deploymentId }),
  dismissRollback: (id, env, deploymentId) => req("POST", `/api/repos/${enc(id)}/environments/${enc(env)}/rollback/dismiss`, { deploymentId }),
  // `preview` (#1791): the name of the preview environment, "" or null to clear it; left out (undefined) it is not sent, so it stays
  setRepoEnvironments:(id, environments, preview) => req("PUT", `/api/admin/repos/${enc(id)}/environments`, preview === undefined ? { environments } : { environments, preview_environment: preview === "" ? null : preview }),
  repoRunImage: (id) => req("GET", `/api/repos/${enc(id)}/run-image`),
  setRepoRunImage: (id, image) => req("PUT", `/api/repos/${enc(id)}/run-image`, { image }),
  restoreSafePoint:(id, body) => req("POST", `/api/repos/${enc(id)}/safe-points/restore`, body),
  epic: (id, epicId) => req("GET", `/api/repos/${enc(id)}/epics/${enc(epicId)}`),
  // Campaigns (#1764). Every call has a bound. A call that times out gives no answer: the page then reads the state again and never sends the POST twice.
  campaigns: () => req("GET", "/api/campaigns", undefined, false, false, undefined, AbortSignal.timeout(CAMPAIGN_READ_MS)),
  campaign: (id) => req("GET", `/api/campaigns/${enc(id)}`, undefined, false, false, undefined, AbortSignal.timeout(CAMPAIGN_READ_MS)),
  createCampaign: (body, key) => req("POST", "/api/campaigns", body, false, false, key ? { "idempotency-key": key } : undefined, AbortSignal.timeout(CAMPAIGN_WRITE_MS)),
  // A start files one story per repository of the dry run, each with GitHub calls of up to 15 s: 10 minutes is above the worst case.
  startCampaign: (id, body) => req("POST", `/api/campaigns/${enc(id)}/start`, body, false, false, undefined, AbortSignal.timeout(CAMPAIGN_START_MS)),
  approveCampaign: (id, body) => req("POST", `/api/campaigns/${enc(id)}/approve`, body, false, false, undefined, AbortSignal.timeout(CAMPAIGN_WRITE_MS)),
  pauseCampaign: (id) => req("POST", `/api/campaigns/${enc(id)}/pause`, {}, false, false, undefined, AbortSignal.timeout(CAMPAIGN_WRITE_MS)),
  resumeCampaign: (id) => req("POST", `/api/campaigns/${enc(id)}/resume`, {}, false, false, undefined, AbortSignal.timeout(CAMPAIGN_WRITE_MS)),
  stopCampaign: (id) => req("POST", `/api/campaigns/${enc(id)}/stop`, {}, false, false, undefined, AbortSignal.timeout(CAMPAIGN_END_MS)),
  takeBackPreview: (id) => req("POST", `/api/campaigns/${enc(id)}/take-back`, { dryRun: true }, false, false, undefined, AbortSignal.timeout(CAMPAIGN_PREVIEW_MS)),
  takeBackCampaign: (id, token) => req("POST", `/api/campaigns/${enc(id)}/take-back`, { confirm: token }, false, false, undefined, AbortSignal.timeout(CAMPAIGN_END_MS)),
  repoMethods: () => req("GET", "/api/repos/methods"),
  addRepo: (body) => req("POST", "/api/repos", body),
  setRepoAuth: (id, body) => req("PUT", `/api/repos/${enc(id)}/auth`, body),
  testRepo: (id) => req("POST", `/api/repos/${enc(id)}/test`, {}),
  moveToGithub: (id, body) => req("POST", `/api/repos/${enc(id)}/move-to-github`, body),
  publishRemote: (id, body) => req("POST", `/api/repos/${enc(id)}/publish-remote`, body),
  repoReady: (id) => req("GET", `/api/repos/${enc(id)}/ready`),
  removeRepo: (id) => req("DELETE", `/api/repos/${enc(id)}`),
  users:() => req("GET", "/api/users"),
  addUser: (body) => req("POST", "/api/users", body),
  saveUser: (id, body) => req("PUT", `/api/users/${enc(id)}`, body),
  blockUser: (id, stopWork) => req("POST", `/api/users/${enc(id)}/block`, { stopWork: !!stopWork }),
  unblockUser: (id) => req("POST", `/api/users/${enc(id)}/unblock`, {}),
  resetUser: (id) => req("POST", `/api/users/${enc(id)}/reset`, {}),
  unlockUser: (id) => req("POST", `/api/users/${enc(id)}/unlock`, {}),
  userAppRepos: (id) => req("GET", `/api/users/${enc(id)}/app-repos`),
  setUserAppRepos: (id, repos) => req("PUT", `/api/users/${enc(id)}/app-repos`, { repos }),
  userLink: (id) => req("POST", `/api/users/${enc(id)}/link`, {}),
  limits: () => req("GET", "/api/users/limits"),
  saveDefaultLimits: (body) => req("PUT", "/api/users/limits", body),
  saveUserLimits: (id, body) => req("PUT", `/api/users/${enc(id)}/limits`, body),
  deleteUser: (id) => req("DELETE", `/api/users/${enc(id)}`),
  serviceAccounts: () => req("GET", "/api/service-accounts"),
  addServiceAccount: (body) => req("POST", "/api/service-accounts", body),
  saveServiceAccount: (id, body) => req("PUT", `/api/service-accounts/${enc(id)}`, body),
  rotateServiceToken: (id) => req("POST", `/api/service-accounts/${enc(id)}/rotate`, {}),
  revokeServiceToken: (id) => req("POST", `/api/service-accounts/${enc(id)}/revoke`, {}),
  /** Which components are promoted, promotable or blocked; `kind` and `id` narrow the list (`id` needs `kind`). */
  promotions: (kind, id) => req("GET", `/api/promotions${kind ? `?kind=${enc(kind)}${id ? `&id=${enc(id)}` : ""}` : ""}`),
  promote: (kind, id, reportId) => req("POST", "/api/promotions", { kind, id, reportId }),
  audit: (filters) => req("GET", `/api/audit${auditQuery(filters)}`),
  autonomy: () => req("GET", "/api/autonomy"),
  /** The changes of the autonomy levels; `target` ("repos:<id>" or "flows:<name>") reads one component in full. */
  autonomyHistory: (target) => req("GET", `/api/autonomy/history${target ? `?target=${enc(target)}` : ""}`),
  promoteAutonomy: (body) => req("POST", "/api/autonomy/promote", body),
  approveAutonomy: (body) => req("POST", "/api/autonomy/approve", body),
  demoteAutonomy: (body) => req("POST", "/api/autonomy/demote", body),
  /** The report. `signal` (optional) cancels it, e.g. when the page is left; it also ends by itself after ACCESS_REPORT_TIMEOUT_MS. */
  accessReport: (signal) => {
    const limit = new AbortController();
    const timer = setTimeout(() => limit.abort(new DOMException("the access report took too long", "TimeoutError")), ACCESS_REPORT_TIMEOUT_MS);
    if (signal?.aborted) limit.abort(signal.reason);
    else signal?.addEventListener("abort", () => limit.abort(signal.reason), { once: true });
    return req("GET", "/api/access-report", undefined, false, false, undefined, limit.signal).finally(() => clearTimeout(timer));
  },
  accessReportExportUrl: (format) => `/api/access-report/export?format=${enc(format)}`,
  auditExportUrl:(filters) => `/api/audit/export${auditQuery(filters)}`,
  allRepos: () => req("GET", "/api/admin/repos"),
  setRepoSettings: (id, body) => req("PUT", `/api/admin/repos/${enc(id)}/settings`, body),
  setRepoReviewRules: (id, text) => req("PUT", `/api/admin/repos/${enc(id)}/review-rules`, { reviewRules: text }),
  setRepoRunDocker:(id, on) => req("PUT", `/api/admin/repos/${enc(id)}/run-docker`, { on }),
  setRepoController: (id, on) => req("PUT", `/api/admin/repos/${enc(id)}/controller`, { on }),
  setRepoReady:(id, body) => req("PUT", `/api/admin/repos/${enc(id)}/ready`, body),
  repoBudget: (id) => req("GET", `/api/admin/repos/${enc(id)}/budget`),
  setRepoBudget: (id, usd) => req("PUT", `/api/admin/repos/${enc(id)}/budget`, { dailyBudgetUsd: usd }),
  transferRepo: (id, email) => req("POST", `/api/admin/repos/${enc(id)}/transfer`, { email }),
  previewRepoWatcher: (repoId, body) => watcherPreview(`/api/admin/repos/${enc(repoId)}/watchers/preview`, body),
  previewRepoWatcherChange: (repoId, id, body) => watcherPreview(`/api/admin/repos/${enc(repoId)}/watchers/${enc(id)}/preview`, body),
  // "Check my setup": the wrong or risky values of a stored watcher; saves nothing
  reviewRepoWatcher: (repoId, id) => req("POST", `/api/admin/repos/${enc(repoId)}/watchers/${enc(id)}/review`, {}, false, false, undefined, AbortSignal.timeout(REVIEW_TIMEOUT_MS)),
  // `shown`: the value of the preview the person confirmed; the server refuses the save when it is stale
  // `reason`: why the change is made, kept with its backup (optional)
  addRepoWatcher: (repoId, body, shown, reason) => watcherSave("POST", withReason(`/api/admin/repos/${enc(repoId)}/watchers`, reason), body, shown),
  saveRepoWatcher: (repoId, id, body, shown, reason) => watcherSave("PUT", withReason(`/api/admin/repos/${enc(repoId)}/watchers/${enc(id)}`, reason), body, shown),
  removeRepoWatcher: (repoId, id, reason) => req("DELETE", withReason(`/api/admin/repos/${enc(repoId)}/watchers/${enc(id)}`, reason)),
  // The recent changes of watchers, newest first; `{ repo, watcher, limit }` are optional. Both calls have a time limit.
  settingBackups: ({ repo, watcher, limit } = {}) => {
    const q = new URLSearchParams();
    if (repo) q.set("repo", repo);
    if (watcher) q.set("watcher", watcher);
    if (limit) q.set("limit", String(limit));
    return req("GET", `/api/admin/setting-backups${q.size ? `?${q}` : ""}`, undefined, false, false, undefined, AbortSignal.timeout(SAVE_TIMEOUT_MS));
  },
  undoSettingBackup: (id, reason) => req("POST", withReason(`/api/admin/setting-backups/${enc(id)}/undo`, reason), undefined, false, false, undefined, AbortSignal.timeout(SAVE_TIMEOUT_MS)),
  // Suggested changes that wait for an admin: `{ repo, watcher, limit }` are optional.
  controllerSuggestions: ({ repo, watcher, limit } = {}) => {
    const q = new URLSearchParams();
    if (repo) q.set("repo", repo);
    if (watcher) q.set("watcher", watcher);
    if (limit) q.set("limit", String(limit));
    return req("GET", `/api/admin/controller-suggestions${q.size ? `?${q}` : ""}`, undefined, false, false, undefined, AbortSignal.timeout(SAVE_TIMEOUT_MS));
  },
  previewControllerSuggestion: (id) => req("POST", `/api/admin/controller-suggestions/${enc(id)}/preview`, undefined, false, false, undefined, AbortSignal.timeout(SAVE_TIMEOUT_MS)),
  approveControllerSuggestion: (id, shown) => req("POST", `/api/admin/controller-suggestions/${enc(id)}/approve`, { shown }, false, false, undefined, AbortSignal.timeout(SAVE_TIMEOUT_MS)),
  dismissControllerSuggestion: (id, reason) => req("POST", withReason(`/api/admin/controller-suggestions/${enc(id)}/dismiss`, reason), undefined, false, false, undefined, AbortSignal.timeout(SAVE_TIMEOUT_MS)),
  /** The stored credentials. `signal` (optional) cancels the call; it also ends by itself after CREDENTIALS_TIMEOUT_MS. */
  allCredentials: (signal) => {
    const limit = new AbortController();
    const timer = setTimeout(() => limit.abort(new DOMException("the credentials took too long", "TimeoutError")), CREDENTIALS_TIMEOUT_MS);
    const onAbort = () => limit.abort(signal.reason);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    return req("GET", "/api/admin/credentials", undefined, false, false, undefined, limit.signal)
      .catch((e) => {
        if (!signal?.aborted && timedOut(e, limit.signal)) throw new Error(CREDENTIALS_LATE_TEXT);
        throw e;
      })
      .finally(() => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      });
  },
  aiAccounts: () => req("GET", "/api/admin/ai-accounts"),
  addAiAccount: (body) => req("POST", "/api/admin/ai-accounts", body),
  removeAiAccount: (id) => req("DELETE", `/api/admin/ai-accounts/${enc(id)}`),
  setUserAiAccount: (id, body) => req("PUT", `/api/users/${enc(id)}/ai-account`, body),
  plugins: () => req("GET", "/api/plugins"),
  pluginUi: () => req("GET", "/api/plugins/ui"),
  adminComponents:() => req("GET", "/api/admin/components"),
  dataImport: () => req("GET", "/api/admin/data/import"),
  install: () => req("GET", "/api/admin/install"),
  activateInstall: () => req("POST", "/api/admin/install/activate"),
  resumeInstall: () => req("POST", "/api/admin/install/resume"),
  retireInstall: (body) => req("POST", "/api/admin/install/retire", body),
  mail: () => req("GET", "/api/admin/mail"),
  setMailPassword: (password) => req("PUT", "/api/admin/mail/password", { password }),
  clearMailPassword: () => req("DELETE", "/api/admin/mail/password"),
  testMail: () => req("POST", "/api/admin/mail/test", undefined, false, false, undefined, AbortSignal.timeout(MAIL_TEST_TIMEOUT_MS)),
  sonar: () => req("GET", "/api/admin/sonar", undefined, false, false, undefined, AbortSignal.timeout(SONAR_TIMEOUT_MS)),
  setSonarToken: (token) => req("PUT", "/api/admin/sonar/token", { token }, false, false, undefined, AbortSignal.timeout(SONAR_TIMEOUT_MS)),
  clearSonarToken: () => req("DELETE", "/api/admin/sonar/token", undefined, false, false, undefined, AbortSignal.timeout(SONAR_TIMEOUT_MS)),
  copilotToken: () => req("GET", "/api/admin/copilot", undefined, false, false, undefined, AbortSignal.timeout(COPILOT_TOKEN_TIMEOUT_MS)),
  setCopilotToken: (token) => req("PUT", "/api/admin/copilot/token", { token }, false, false, undefined, AbortSignal.timeout(COPILOT_TOKEN_TIMEOUT_MS)),
  clearCopilotToken: () => req("DELETE", "/api/admin/copilot/token", undefined, false, false, undefined, AbortSignal.timeout(COPILOT_TOKEN_TIMEOUT_MS)),
  deployToken: () => req("GET", "/api/admin/deploy", undefined, false, false, undefined, AbortSignal.timeout(DEPLOY_TOKEN_TIMEOUT_MS)),
  setDeployToken: (token) => req("PUT", "/api/admin/deploy/token", { token }, false, false, undefined, AbortSignal.timeout(DEPLOY_TOKEN_TIMEOUT_MS)),
  clearDeployToken: () => req("DELETE", "/api/admin/deploy/token", undefined, false, false, undefined, AbortSignal.timeout(DEPLOY_TOKEN_TIMEOUT_MS)),
  checkSonar: () => req("POST", "/api/admin/sonar/check"),
  confirmImport: (override = false) => req("POST", "/api/admin/data/import-confirm", override ? { override } : undefined),
  dataSelection: () => req("GET", "/api/admin/data/selection"),
  saveDataSelection: (selection) => req("PUT", "/api/admin/data/selection", { selection }),
  // `stay`: a 401 must not reload the page while a typed idea is kept in memory
  refinement: (stay = false) => req("GET", "/api/refinement", undefined, stay),
  // `stay`: a 401 must not reload the page, so the typed idea is still there
  createRefinement: (body) => req("POST", "/api/refinement", body, true),
  refinementBacklog: (repo) => req("GET", `/api/refinement/backlog?repo=${enc(repo)}`),
  // `stay`: a poll that runs while text is typed must not reload the page on a 401
  refinementSession: (id, stay = false) => req("GET", `/api/refinement/${enc(id)}`, undefined, stay),
  renameRefinement: (id, body) => req("PUT", `/api/refinement/${enc(id)}`, body),
  dropRefinement: (id) => req("POST", `/api/refinement/${enc(id)}/drop`, {}),
  restoreRefinement: (id) => req("POST", `/api/refinement/${enc(id)}/restore`, {}),
  removeBuildLabel: (id) => req("POST", `/api/refinement/${enc(id)}/source/remove-build-label`, {}),
  askArchitect: (id) => req("POST", `/api/refinement/${enc(id)}/architect`, {}),
  askUnderstand: (id, words) => req("POST", `/api/refinement/${enc(id)}/understand`, words ? { words } : {}),
  // The guide's own session (Get started, step 6): made once per account from the saved answers.
  guideSession: () => req("POST", "/api/refinement", { guide: true }, true),
  repoWatchers: (repoId) => watcherRead(`/api/admin/repos/${enc(repoId)}/watchers`),
  askRound: (id) => req("POST", `/api/refinement/${enc(id)}/round`, {}),
  askOwnQuestion: (id, question) => req("POST", `/api/refinement/${enc(id)}/ask`, { question }),
  answerQuestion: (id, qid, body) => req("POST", `/api/refinement/${enc(id)}/questions/${enc(qid)}/answer`, body),
  acceptProposal: (id, pid) => req("POST", `/api/refinement/${enc(id)}/proposals/${enc(pid)}/accept`, {}),
  rejectProposal: (id, pid) => req("POST", `/api/refinement/${enc(id)}/proposals/${enc(pid)}/reject`, {}),
  changeMapEntry: (id, eid, text) => req("PUT", `/api/refinement/${enc(id)}/map/${enc(eid)}`, { text }),
  removeMapEntry: (id, eid) => req("DELETE", `/api/refinement/${enc(id)}/map/${enc(eid)}`),
  addDraft: (id) => req("POST", `/api/refinement/${enc(id)}/drafts`, {}),
  saveDraft: (id, did, body) => req("PUT", `/api/refinement/${enc(id)}/drafts/${enc(did)}`, body, true),
  removeDraft: (id, did) => req("DELETE", `/api/refinement/${enc(id)}/drafts/${enc(did)}`),
  // `stay`: a 401 must not reload the page while another field holds text that is not saved
  suggestField: (id, did, field) => req("POST", `/api/refinement/${enc(id)}/drafts/${enc(did)}/suggest`, { field }, true),
  acceptSuggestion: (id, did, xid, body = {}) => req("POST", `/api/refinement/${enc(id)}/drafts/${enc(did)}/suggestions/${enc(xid)}/accept`, body, true),
  reviewDraft: (id, did) => req("POST", `/api/refinement/${enc(id)}/drafts/${enc(did)}/review`, {}, true),
  checkReady: (id, did) => req("POST", `/api/refinement/${enc(id)}/drafts/${enc(did)}/ready-check`, {}, true),
  acceptAnyway: (id, did, item, reason) => req("POST", `/api/refinement/${enc(id)}/drafts/${enc(did)}/ready/${enc(item)}/accept`, { reason }, true),
  removeAccepted: (id, did, item) => req("DELETE", `/api/refinement/${enc(id)}/drafts/${enc(did)}/ready/${enc(item)}/accept`, undefined, true),
  askImpact: (id, did) => req("POST", `/api/refinement/${enc(id)}/drafts/${enc(did)}/impact`, {}, true),
  askSplit: (id, did, own) => req("POST", `/api/refinement/${enc(id)}/drafts/${enc(did)}/split`, own ? { own } : {}, true),
  confirmSplit: (id, did, body) => req("POST", `/api/refinement/${enc(id)}/drafts/${enc(did)}/split/confirm`, body, true),
  moveCriterion: (id, did, cid, to) => req("POST", `/api/refinement/${enc(id)}/drafts/${enc(did)}/criteria/${enc(cid)}/move`, { to }, true),
  mergeDrafts: (id, did, other) => req("POST", `/api/refinement/${enc(id)}/drafts/${enc(did)}/merge`, { with: other }, true),
  setReviewLabel: (id, did, add) => req("PUT", `/api/refinement/${enc(id)}/drafts/${enc(did)}/review-label`, { add: Boolean(add) }, true),
  moveToNotes: (id, did, body) => req("POST", `/api/refinement/${enc(id)}/drafts/${enc(did)}/move-to-notes`, body, true),
  rejectSuggestion: (id, did, xid, body = {}) => req("POST", `/api/refinement/${enc(id)}/drafts/${enc(did)}/suggestions/${enc(xid)}/reject`, body, true),
  publishPlan: (id) => req("GET", `/api/refinement/${enc(id)}/publish`),
  publish: (id, body) => req("POST", `/api/refinement/${enc(id)}/publish`, body),
  setEpic: (id, issue) => req("PUT", `/api/refinement/${enc(id)}/epic`, { issue }),
  queue: () => req("GET", "/api/queue"),
  config: () => req("GET", "/api/config"),
  settings: () => req("GET", "/api/settings"),
  busyState: () => req("GET", "/api/busy"),
  setBusy: (hours) => req("POST", "/api/busy", hours ? { hours } : {}),
  endBusy: () => req("DELETE", "/api/busy"),
  restartState: () => req("GET", "/api/restart"),
  /** The skills published or imported that no run can select, and problem lines. `signal` (optional) sets a time limit. */
  skillLibrary: (signal) => req("GET", "/api/skills/library", undefined, false, false, undefined, signal),
  /** The built-in skills with a library copy or a choice, and which one runs use. `signal` (optional) sets a time limit. */
  skillLibraryVersions: (signal) => req("GET", "/api/skills/library-versions", undefined, false, false, undefined, signal),
  /** Chooses (`use: "library"`) or undoes (`use: "built-in"`) the library copy of one built-in skill. */
  setSkillLibraryVersion: (id, use) => req("POST", "/api/skills/library-versions", { id, use }, false, false, undefined, AbortSignal.timeout(15000)),
  requestRestart: () => req("POST", "/api/restart"),
  cancelRestart: () => req("DELETE", "/api/restart"),
  saveConfig: (config, version = configVersions.get(config), reason) => req("PUT", withReason("/api/config", reason), config, false, false, version ? { "x-config-version": version } : undefined),
  resetSetting: (key, version, reason) => req("POST", withReason("/api/settings/reset", reason), { key }, false, false, version ? { "x-config-version": version } : undefined),
  // The recent changes of the settings, newest first. Both calls have a time limit.
  configBackups: ({ limit } = {}) => req("GET", `/api/settings/backups${limit ? `?limit=${enc(String(limit))}` : ""}`, undefined, false, false, undefined, AbortSignal.timeout(SAVE_TIMEOUT_MS)),
  undoConfigBackup: (id, reason) => req("POST", withReason(`/api/settings/backups/${enc(id)}/undo`, reason), undefined, false, false, undefined, AbortSignal.timeout(SAVE_TIMEOUT_MS)),
  watchers: () => req("GET", "/api/watchers"),
  monitor: () => req("GET", "/api/monitor"),
  monitorTrends: (days) => req("GET", `/api/monitor/trends${days ? `?days=${enc(String(days))}` : ""}`, undefined, false, false, undefined, AbortSignal.timeout(SAVE_TIMEOUT_MS)),
  monitorOff: () => req("POST", "/api/monitor/off", {}),
  monitorOn: () => req("POST", "/api/monitor/on", {}),
  muteMonitor: (body) => req("POST", "/api/monitor/mutes", body),
  monitorFinding: (id) => req("GET", "/api/monitor/findings/" + enc(id)),
  monitorStory: (finding) => req("POST", "/api/monitor/story", { finding }),
  retryMonitor: (finding) => req("POST", "/api/monitor/retry", { finding }),
  unmuteMonitor: (id) => req("DELETE", `/api/monitor/mutes/${enc(id)}`),
  tickWatcher:(id) => req("POST", `/api/watchers/${enc(id)}/tick`, {}),
  providers: () => req("GET", "/api/providers"),
  onboardingAgents: () => req("GET", "/api/onboarding/agents"),
  // `from`: the last answer of the server; its config version goes with the save, so a stale save is refused (409).
  saveOnboardingAgents: (answers, replace = [], from) => {
    const v = from ? configVersions.get(from) : undefined;
    return req("PUT", "/api/onboarding/agents", { answers, replace }, false, false, v ? { "x-config-version": v } : undefined);
  },
  // The coder and the reviewer (#1389). The server runs the setup check first (several programs in a row), so the time limit is generous.
  agentRoles: () => req("GET", "/api/agent-roles", undefined, false, false, undefined, AbortSignal.timeout(ROLES_TIMEOUT_MS)),
  saveAgentRoles: (change, from) => rolesSave("/api/agent-roles", change, from),
  repoAgentRoles: (id) => req("GET", `/api/admin/repos/${enc(id)}/agent-roles`, undefined, false, false, undefined, AbortSignal.timeout(ROLES_TIMEOUT_MS)),
  saveRepoAgentRoles: (id, change, from) => rolesSave(`/api/admin/repos/${enc(id)}/agent-roles`, change, from),
  // Where this account is in the Get started guide: { step, answers }.
  starters: () => req("GET", "/api/starters"),
  startProject: (id, body) => req("POST", `/api/starters/${enc(id)}/project`, body, false, false, undefined, AbortSignal.timeout(START_TIMEOUT_MS)),
  onboardingProgress: () => req("GET", "/api/onboarding/progress", undefined, false, false, undefined, AbortSignal.timeout(PROGRESS_TIMEOUT_MS)),
  saveOnboardingProgress: (p) => req("PUT", "/api/onboarding/progress", p, false, false, undefined, AbortSignal.timeout(PROGRESS_TIMEOUT_MS)),
  clearOnboardingProgress: () => req("DELETE", "/api/onboarding/progress"),
  onboardingSignIn: (tool) => req("POST", "/api/onboarding/sign-in", { tool }),
  onboardingTestCall: (tool) => req("POST", "/api/onboarding/test-call", { tool }),
  setupCheck: (needs = []) => req("GET", "/api/setup-check" + (needs.length ? "?need=" + encodeURIComponent(needs.join(",")) : "")),
  testModel: (spec) => req("POST", "/api/providers/test", { spec }),
  next: () => req("GET", "/api/next"),
  health: () => req("GET", "/api/health"),
  governor: () => req("GET", "/api/governor"),
  reliability: () => req("GET", "/api/reliability"),
  reliabilityWeek: () => req("GET", "/api/reliability/week"),
  reliabilityRounds: () => req("GET", "/api/reliability/rounds"),
  budgetOverride: (repo, hours) => req("POST", "/api/reliability/override", { repo, hours }),
  yourTurn: () => req("GET", "/api/your-turn"),
  since: (from) => req("GET", `/api/since?since=${enc(from)}`),
  dismissTurn: (key) => req("POST", "/api/your-turn/dismiss", { key }),
  // Without a key every dismissed item comes back; only a missing key means "all".
  restoreTurn: (key) => req("POST", "/api/your-turn/restore", key === undefined ? {} : { key }),
  myTurn: () => req("GET", "/api/your-turn/mine"),
  // Change requests (#812). `changes` answers { changes: [...] }.
  changes: (repo) => req("GET", `/api/changes?repo=${enc(repo)}`),
  change: (id) => req("GET", `/api/changes/${enc(id)}`),
  createChange: (body) => req("POST", "/api/changes", body, true),
  answerChange: (id, body) => req("POST", `/api/changes/${enc(id)}/answers`, body, true),
  saveChangeCard: (id, did, body) => req("PUT", `/api/changes/${enc(id)}/cards/${enc(did)}`, body, true),
  buildChange: (id) => req("POST", `/api/changes/${enc(id)}/build`, {}),
  laterChange: (id) => req("POST", `/api/changes/${enc(id)}/later`, {}),
  retryChange: (id) => req("POST", `/api/changes/${enc(id)}/retry`, {}),
  turnDetail: (key) => req("GET", `/api/your-turn/detail?key=${enc(key)}`),
  actTurn: (body) => req("POST", "/api/your-turn/act", body),
  turnChange: (body) => req("POST", "/api/your-turn/change", body),
  clarity: () => req("GET", "/api/clarity"),
  board: () => req("GET", "/api/board"),
  stats: () => req("GET", "/api/stats"),
  testTimes: () => req("GET", "/api/test-times"),
  /** `params`: { repo, flow, model, policy, days }; only the ones that are set, in that order. */
  outcomes: (params) => {
    const p = params ?? {};
    const text = ["repo", "flow", "model", "policy", "days"]
      .filter((k) => p[k] !== undefined && p[k] !== null && String(p[k]) !== "")
      .map((k) => `${k}=${enc(String(p[k]))}`).join("&");
    return req("GET", text ? `/api/outcomes?${text}` : "/api/outcomes");
  },
  preview: (id) => req("GET", `/api/repos/${enc(id)}/preview`),
  startPreview: (id, version, runId) => req("POST", `/api/repos/${enc(id)}/preview`, runId ? { version, runId } : { version }),
  stopPreview: (id) => req("DELETE", `/api/repos/${enc(id)}/preview`),
  evals: () => req("GET", "/api/evals"),
  clean: (opts) => req("POST", "/api/clean", opts),
  // Ask Foundry. `stay`: a typed question must survive a session that ended.
  helpConversations: (archived = false) => req("GET", `/api/help/conversations${archived ? "?archived=1" : ""}`, undefined, true),
  helpConversation: (id) => req("GET", `/api/help/conversations/${enc(id)}`, undefined, true),
  retryHelp: (id) => req("POST", `/api/help/conversations/${enc(id)}/retry`, {}, true),
  cancelHelp: (id) => req("POST", `/api/help/conversations/${enc(id)}/cancel`, {}, true),
  rateHelp: (id, body) => req("POST", `/api/help/conversations/${enc(id)}/feedback`, body, true),
  solveHelp: (id) => req("POST", `/api/help/conversations/${enc(id)}/complete`, { resolved: true }, true),
  helpOffer: (id, body) => req("POST", `/api/help/conversations/${enc(id)}/actions`, body, true),
  helpHandoffs: (id, message) => req("GET", `/api/help/conversations/${enc(id)}/handoffs?message=${enc(message)}`, undefined, true),
  recordHandoff: (id, body) => req("POST", `/api/help/conversations/${enc(id)}/handoffs`, body, true),
  prepareHelpAction: (id, body) => req("POST", `/api/help/conversations/${enc(id)}/actions`, body, true),
  confirmHelpAction: (id, body) => req("POST", `/api/help/conversations/${enc(id)}/actions/confirm`, body, true),
  cancelHelpAction: (id, token) => req("POST", `/api/help/conversations/${enc(id)}/actions/cancel`, { token }, true),
  archiveHelp: (id) => req("POST", `/api/help/conversations/${enc(id)}/archive`, {}, true),
  restoreHelp: (id) => req("POST", `/api/help/conversations/${enc(id)}/restore`, {}, true),
  deleteHelp: (id) => req("DELETE", `/api/help/conversations/${enc(id)}`, undefined, true),
  askHelp: (id, body) => req("POST", id ? `/api/help/conversations/${enc(id)}/messages` : "/api/help/conversations", body, true),
  search: (q) => req("GET", `/api/search?q=${enc(q)}`),
  /** The recent items again, as the server sees them now: `refs` are { type, id }, answered in the groups of a search. */
  recent: (refs) => req("GET", `/api/search?${refs.map((r) => `id=${enc(`${r.type}:${r.id}`)}`).join("&")}`),
  events: (id) => {
    if (viewAs && viewEnded) throw Object.assign(new Error(VIEW_ENDED_TEXT), { status: 403 });
    return new EventSource(withAs(`/api/runs/${enc(id)}/events`));
  },
};
