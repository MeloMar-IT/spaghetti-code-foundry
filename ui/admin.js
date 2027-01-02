import { api, configVersion } from "./api.js";
import { confirmDialog, fieldFor, h, markInvalid, mount, saveToast, unconfirmedWarning, toast } from "./dom.js";
import { describedSections, generatedSection, hintFor, hinted, startupSection } from "./admin-sections.js";
import { skillsSection } from "./settings-skills.js";
import { check, field as f, input, lockReadOnly } from "./fields.js";
import { poller } from "./live.js";
import { promotionPanel } from "./promotions.js";
import { componentsPanel } from "./admin-components.js";
import { dataSelectionPanel, importPausedNotice } from "./admin-data.js";
import { installPanel } from "./admin-install.js";
import { mailPanel } from "./mail-panel.js";
import { sonarPanel } from "./sonar-panel.js";
import { deployTokenPanel } from "./deploy-token-panel.js";
import { pluginsPanel } from "./admin-plugins.js";
import { pluginSettingCards } from "./plugins.js";
import { errorState, explainError, loadingState } from "./states.js";
import { reasonField, renderConfigChanges } from "./setting-backups.js";
import { refreshSharing } from "./metrics-sharing.js";
import { settingsPage } from "./templates.js";

const num = (el) => (el.value.trim() === "" ? undefined : Number(el.value));

export { lastOkText, watcherNotes, storiesLine, storiesRow, watcherStateMark, describeWatcher, watcherGroups, monitorEntry } from "./watchers.js";

/** The `notify` setting from the raw values of the Settings controls (strings for text, booleans for checkboxes). */
export function notifyFrom(v) {
  const t = (x) => String(x ?? "").trim();
  return {
    macos: !!v.macos,
    // empty: the server keeps the stored webhook; null removes it
    slack_webhook: t(v.slack) || (v.removeSlack ? null : undefined),
    command: t(v.command) || undefined,
    on: v.on,
    successes: !!v.successes,
    throttle_minutes: t(v.throttle) === "" ? 5 : Number(v.throttle),
    quiet_hours: t(v.quietFrom) && t(v.quietTo) ? { from: t(v.quietFrom), to: t(v.quietTo) } : undefined,
    daily_summary_at: t(v.summaryAt) || undefined,
  };
}

/** The `server` setting from the raw values of the Network controls. */
export function serverFrom(v) {
  return {
    listen: String(v.listen ?? "").trim() || "127.0.0.1",
    allowed_hosts: String(v.hosts ?? "").split(/[\s,]+/).filter(Boolean),
    allow_insecure_http: !!v.insecure,
    public_url: String(v.publicUrl ?? "").trim() || undefined,
    memory_limit_mb: String(v.memoryMb ?? "").trim() === "" ? 2048 : Number(v.memoryMb),
  };
}

// ── settings ──

const WAIT_WHY = {
  settings: "The server waits to restart for a changed setting.",
  new_version: "The server waits to restart on a new version.",
  data_folder: "The server waits to restart onto a moved data folder.",
  health: "The server waits to restart at a safe moment: running push, merge and release steps finish first, other runs are resumed after it.",
};

/**
 * The box about a restart: what needs one, and the button or the wait. Null when `view` is not a restart view
 * (an old server) or there is nothing to say.
 */
export function restartBox(view, { onRequest, onCancel, readOnly = false } = {}) {
  if (!view || !Array.isArray(view.needed)) return null;
  const w = view.waiting;
  if (w) {
    const left = w.activeRuns > 0
      ? `${w.activeRuns} active run${w.activeRuns === 1 ? "" : "s"} left — no new runs start and the watchers are stopped until then.`
      : "It restarts in a moment.";
    return h("div", { class: "card mb-14" },
      h("p", { class: "status flush", role: "status" }, `${WAIT_WHY[w.why] ?? WAIT_WHY.new_version} ${left}`),
      w.cancellable && !readOnly ? h("button", { onClick: () => onCancel?.() }, "Cancel the restart") : null);
  }
  if (view.needed.length === 0) return null;
  const list = view.needed.map((n) => `${n.label} ${n.running} → ${n.saved}`).join("; ");
  return h("div", { class: "card mb-14" },
    h("p", { class: "status bad flush", role: "status" }, `A restart is needed: ${list}.`),
    view.canRestart
      ? (readOnly ? null : h("button", { class: "primary", onClick: () => onRequest?.() }, "Restart when no change is running"))
      : h("p", { class: "muted flush" }, view.manual ?? "Stop the server and start it again to use the new values."));
}

const SETTINGS_LINE = "How this server runs: limits, notifications, GitHub and safety";

export async function renderSettings(main, { readOnly = false } = {}) {
  mount(main, settingsPage({ title: "Settings", status: h("span", { class: "muted" }, SETTINGS_LINE), sections: loadingState("Loading settings…", { rows: 6, shape: "detail" }) }));
  const [c, info, s, restart] = await Promise.all([api.config(), api.info(), api.settings(), api.restartState().catch(() => undefined)]);
  const described = Array.isArray(s?.settings) ? s.settings : [];
  const startup = Array.isArray(s?.startup) ? s.startup : [];
  const hint = (key, extra) => hintFor(described, key, extra);
  const section = (title, ...children) => h("div", { class: "card mb-14" }, h("h3", {}, title), ...children);
  const skills = skillsSection(described, c.skills, { disabled: readOnly });
  // The skills no run can use: a read-only list; it is loaded again after a save, since approvals change it.
  const loadUnused = () => api.skillLibrary(AbortSignal.timeout(15000)).then((a) => skills.showUnused(a)).catch((e) => skills.showUnused(undefined, e));
  void loadUnused();
  // The library versions of built-in skills: a choice is one bounded call; the group is read again after it, and a failed call is a toast.
  const loadLibrary = () => api.skillLibraryVersions(AbortSignal.timeout(15000)).then((a) => skills.showLibrary(a, undefined, { onChoose: chooseLibrary })).catch((e) => skills.showLibrary(undefined, e));
  // A failed or timed-out save may still have been written: the group is read again either way, and the failure is a toast.
  const chooseLibrary = (id, use) =>
    api.setSkillLibraryVersion(id, use).then(
      () => loadLibrary(),
      (e) => {
        toast(explainError(e, { what: "The library version could not be changed." }).what, "error");
        return loadLibrary();
      },
    );
  void loadLibrary();
  let version = configVersion(c);
  const budget = input(c.daily_budget_usd ?? "", { type: "number", step: "0.5", placeholder: "no limit" });
  const projectBudget = input(c.simple_project_daily_budget_usd ? String(c.simple_project_daily_budget_usd) : "", { type: "number", step: "0.5", min: 0, placeholder: "no default" });
  const limits = check(c.cost_limits !== false, "Enforce cost limits (run, step and daily budgets)");
  const conc = input(String(c.concurrency), { type: "number", min: 1 });
  const bugShare = input(String(c.bug_slots_percent ?? 33), { type: "number", min: 1, max: 100 });
  const protectedB = input(c.protected_branches.join(", "), { class: "mono" });
  const macos = check(c.notify.macos, "Desktop notifications");
  let hookSet = c.notify.slack_webhook_set === true;
  const slack = input("", { class: "mono", placeholder: "https://hooks.slack.com/services/…", autocomplete: "off" });
  const slackState = h("span", {}, hookSet ? "set" : "not set");
  const slackRemove = check(false, "Remove the Slack webhook");
  slackRemove.el.disabled = !hookSet;
  const cmd = input(c.notify.command ?? "", { class: "mono", placeholder: 'e.g. say "$FACTORY_STATUS"' });
  const successes = check(c.notify.successes, "Also notify when a run succeeds");
  const throttle = input(c.notify.throttle_minutes ?? 5, { type: "number", min: 1 });
  const quietFrom = input(c.notify.quiet_hours?.from ?? "", { type: "time" });
  const quietTo = input(c.notify.quiet_hours?.to ?? "", { type: "time" });
  const summaryAt = input(c.notify.daily_summary_at ?? "", { type: "time" });
  const on = ["succeeded", "failed", "stopped", "waiting", "cancelled"].map((s) => [s, check(c.notify.on.includes(s), s)]);
  const botName = input(c.bot.name ?? "", { placeholder: "claude-factory[bot]" });
  const botEmail = input(c.bot.email ?? "", { class: "mono" });
  const botToken = input(c.bot.gh_token_env ?? "", { class: "mono", placeholder: "FACTORY_GH_TOKEN" });
  const appId = input(c.github_app?.app_id ?? "", { class: "mono" });
  const appSlug = input(c.github_app?.slug ?? "", { class: "mono" });
  const instId = input(c.github_app?.installation_id ?? "", { class: "mono" });
  const keyPath = input(c.github_app?.private_key_path ?? "", { class: "mono", placeholder: "/path/to/app.private-key.pem" });
  const sbxClaude = check(c.sandbox.claude, "Sandbox agents' shell commands by default");
  const sbxOff = check(c.sandbox.user_runs === "off", "Allow user runs without the OS sandbox");
  const secrets = check(c.secret_scan !== false, "Block pushes that add secrets (API keys, tokens, private keys, .env files)");
  const hotfix = check(c.hotfix_to_main === true, "Hotfixes: build bug-fix changes on a hotfix branch and merge them into main without a person (only the unchanged built-in issue-gitflow)");
  const sbxImage = input(c.sandbox.docker_image ?? "", { class: "mono", placeholder: "e.g. node:22" });
  const selfUpdate = check(c.self_update?.enabled === true, "Self-update: when main of the Foundry's own repository has new commits, build and test them and restart on the new version without a person");
  const selfRepo = input(c.self_update?.repo ?? "", { class: "mono", placeholder: "owner/name" });
  const selfChannel = h("select", {}, [["", "Automatic"], ["early", "early"], ["stable", "stable"]].map(([v, l]) => h("option", { value: v }, l)));
  selfChannel.value = c.self_update?.channel ?? "";
  const selfTests = h("select", {}, [["github", "GitHub's checks, else a short check"], ["smoke", "A short check"], ["full", "The whole test suite here"]].map(([v, l]) => h("option", { value: v }, l)));
  selfTests.value = c.self_update?.tests ?? "github";
  const net = c.server ?? { listen: "127.0.0.1", allowed_hosts: [], allow_insecure_http: false, memory_limit_mb: 2048 };
  const memIn = input(String(net.memory_limit_mb ?? 2048), { type: "number", min: 0, step: 1 });
  const listenSel = h("select", {}, ["127.0.0.1", "::1", "0.0.0.0", "::"].map((a) => h("option", { value: a }, a)));
  listenSel.value = net.listen;
  const hostsIn = input(net.allowed_hosts.join(", "), { class: "mono", placeholder: "mymac.local" });
  const publicIn = input(net.public_url ?? "", { class: "mono", placeholder: "https://mymac.local", autocomplete: "off" });
  const insecure = check(net.allow_insecure_http, "Allow plain HTTP from other computers");
  const auditDays = input(String(c.audit?.retention_days ?? 180), { type: "number", min: 1, max: 3650, step: 1 });
  const archiveDays = input(String(c.runs_archive_days ?? 30), { type: "number", min: 1, max: 3650, step: 1 });
  const redesign = check(c.ui?.redesign === true, "Show the redesigned pages (still being built)");
  const err = h("div");
  const restartSlot = h("div");
  let poll;
  const drawRestart = (view) => mount(restartSlot, restartBox(view, { onRequest: () => restartAction(api.requestRestart), onCancel: () => restartAction(api.cancelRestart), readOnly }));
  const restartAction = async (call) => {
    try {
      const view = await call();
      mount(err);
      if (poll) poll.show(view);
      else drawRestart(view);
    } catch (e) {
      mount(err, h("div", { class: "errors", role: "alert" }, e.message));
    }
  };
  drawRestart(restart);
  // Only a server that has the restart route gets the poller: the box follows the runs, another admin and the restart itself.
  if (restart && Array.isArray(restart.needed)) poll = poller({ load: () => api.restartState().catch(() => null), draw: drawRestart, every: 5000 });
  const saveNote = h("span", { class: "status", role: "status" });
  const why = reasonField();
  const changesBox = h("div", { class: "card mb-14" });
  // after an undo the whole page is drawn again, so it shows the values that are back
  let left = false;
  let redrawn;
  const redraw = async () => {
    if (left) return;
    poll?.stop();
    try {
      redrawn = await renderSettings(main, { readOnly });
      if (left) redrawn();
    } catch (e) {
      mount(main, errorState(explainError(e, { what: "Could not load the settings." })));
    }
  };
  const drawChanges = () => void renderConfigChanges(changesBox, { readOnly, onUndone: redraw });
  const saveBtn = h("button", { class: "primary", onClick: () => save() }, "Save");
  // the controls a server sentence can name, by the key of the setting
  const fields = {
    allowed_hosts: hostsIn, public_url: publicIn, memory_limit_mb: memIn, listen: listenSel, daily_budget_usd: budget, simple_project_daily_budget_usd: projectBudget, concurrency: conc, bug_slots_percent: bugShare, protected_branches: protectedB, retention_days: auditDays,
    slack_webhook: slack, command: cmd, throttle_minutes: throttle, quiet_hours: quietFrom, daily_summary_at: summaryAt, gh_token_env: botToken,
    app_id: appId, slug: appSlug, installation_id: instId, private_key_path: keyPath, docker_image: sbxImage, repo: selfRepo, name: botName, email: botEmail,
  };
  const extra = describedSections(c, described, { section, readOnly });
  const askScf = generatedSection("Ask Foundry", "help.", c, described, { section, readOnly });
  const simpleCard = generatedSection("Simple view", "simple.", c, described, { section, readOnly });
  const deliveryCard = generatedSection("Delivery", "delivery.", c, described, { section, readOnly });
  const policyCard = generatedSection("Policy", "policy.", c, described, { section, readOnly });
  const promotionCard = generatedSection("Promotion", "promotion.", c, described, { section, readOnly });
  const governorCard = generatedSection("Load governor", "governor.", c, described, { section, readOnly });
  const gateCard = generatedSection("Promotion gate", "governance.", c, described, { section, readOnly });
  const retryCard = generatedSection("Retries", "auto_retry.", c, described, { section, readOnly });
  const watchdogCard = generatedSection("Watchdog", "watchdog.", c, described, { section, readOnly });
  const sizeCard = generatedSection("Change sizes", "size.", c, described, { section, readOnly });
  const reliabilityCard = generatedSection("Reliability targets", "reliability.", c, described, { section, readOnly });
  const backupCard = generatedSection("Scheduled backups", "backup.", c, described, { section, readOnly });
  const sonarCard = generatedSection("SonarQube", "sonar.", c, described, { section, readOnly });
  const containersCard = generatedSection("Run containers", "containers.", c, described, { section, readOnly });
  const localModelsCard = generatedSection("Local models", "local_models.", c, described, { section, readOnly });
  const mailCard = generatedSection("E-mail", "mail.", c, described, { section, readOnly });
  const mail = mailPanel({ readOnly });
  const restartsCard = generatedSection("Restarts", "restarts.", c, described, { section, readOnly });
  const controllerCard = generatedSection("Controller", "controller.", c, described, { section, readOnly });
  const approvalsCard = generatedSection("Approvals", "approvals.", c, described, { section, readOnly });
  const contractsCard = generatedSection("Contract suites", "contracts.", c, described, { section, readOnly });
  const limitsCard = generatedSection("Spending limits", "limits.", c, described, { section, readOnly });
  const sharingCard = generatedSection("Metrics sharing", "metrics_sharing.", c, described, { section, readOnly });
  const identityCard = generatedSection("Identity provider groups", "identity.", c, described, { section, readOnly });
  // one card per settings section a plugin registered; none without plugins
  const pluginCards = pluginSettingCards(c, s?.plugins, { section, readOnly });
  // the hand-built controls and the current controls of the described cards (those are drawn again when their message changes)
  const fieldsNow = () => ({ ...fields, ...extra.inputs(), ...askScf.inputs(), ...simpleCard.inputs(), ...deliveryCard.inputs(), ...policyCard.inputs(), ...promotionCard.inputs(), ...governorCard.inputs(), ...gateCard.inputs(), ...retryCard.inputs(), ...watchdogCard.inputs(), ...sizeCard.inputs(),...reliabilityCard.inputs(), ...backupCard.inputs(), ...sonarCard.inputs(), ...containersCard.inputs(), ...localModelsCard.inputs(),...mailCard.inputs(),...restartsCard.inputs(), ...controllerCard.inputs(), ...approvalsCard.inputs(),...contractsCard.inputs(), ...limitsCard.inputs(), ...sharingCard.inputs(), ...identityCard.inputs(),...pluginCards.inputs() });
  const QUOTED = new Set(["name", "email", "repo", "command", "pass"]);
  const SETTINGS_PAIRS = Object.keys(fieldsNow()).map((k) => [new RegExp(QUOTED.has(k) ? `"${k}"` : `\\b${k}\\b`), k]);

  const save = async () => {
    const bad = extra.check() ?? askScf.check() ?? simpleCard.check() ?? deliveryCard.check() ?? policyCard.check() ?? promotionCard.check() ?? governorCard.check() ?? gateCard.check() ?? retryCard.check() ?? watchdogCard.check() ?? sizeCard.check() ??reliabilityCard.check() ?? backupCard.check() ?? sonarCard.check() ?? containersCard.check() ?? localModelsCard.check() ??mailCard.check() ??restartsCard.check() ?? controllerCard.check() ?? approvalsCard.check()?? contractsCard.check() ?? limitsCard.check() ?? sharingCard.check() ?? identityCard.check() ?? pluginCards.check();
    if (bad) {
      mount(err);
      saveNote.setAttribute("class", "status bad");
      mount(saveNote, "Not saved.");
      bad.focus();
      return;
    }
    const risks = skills.risks();
    if (risks.length && !(await confirmDialog({ title: "Lower the safety of skills?", text: risks.map((r) => r.text).join(" "), confirm: "Save anyway" }))) {
      saveNote.setAttribute("class", "status bad");
      mount(saveNote, "Not saved.");
      return;
    }
    const v = extra.values();
    const next = {
      ...c,
      skills: skills.value(),
      ui: { ...c.ui, redesign: redesign.el.checked },
      audit: { ...c.audit, retention_days: auditDays.value.trim() === "" ? 180 : Number(auditDays.value) },
      runs_archive_days: archiveDays.value.trim() === "" ? 30 : Number(archiveDays.value),
      server: serverFrom({ listen: listenSel.value, hosts: hostsIn.value, publicUrl: publicIn.value, memoryMb: memIn.value, insecure: insecure.el.checked }),
      daily_budget_usd: num(budget),
      simple_project_daily_budget_usd: num(projectBudget) ?? 0,
      cost_limits: limits.el.checked,
      concurrency: Number(conc.value) || 1,
      bug_slots_percent: Number(bugShare.value) || 33,
      protected_branches: protectedB.value.split(",").map((s) => s.trim()).filter(Boolean),
      secret_scan: secrets.el.checked,
      hotfix_to_main: hotfix.el.checked,
      self_update: { enabled: selfUpdate.el.checked, repo: selfRepo.value.trim() || undefined, channel: selfChannel.value || undefined, tests: selfTests.value },
      notify: notifyFrom({
        macos: macos.el.checked, slack: slack.value, removeSlack: slackRemove.el.checked, command: cmd.value, on: on.filter(([, x]) => x.el.checked).map(([s]) => s),
        successes: successes.el.checked, throttle: throttle.value, quietFrom: quietFrom.value, quietTo: quietTo.value, summaryAt: summaryAt.value,
      }),
      bot: { name: botName.value.trim() || undefined, email: botEmail.value.trim() || undefined, gh_token_env: botToken.value.trim() || undefined },
      github_app: appId.value.trim()
        ? { app_id: appId.value.trim(), private_key_path: keyPath.value.trim(), slug: appSlug.value.trim() || undefined, installation_id: instId.value.trim() || undefined }
        : undefined,
      help: askScf.values(),
      simple: simpleCard.values(),
      delivery: deliveryCard.values(),
      policy: policyCard.values(),
      promotion: promotionCard.values(),
      governor: governorCard.values(),
      governance: gateCard.values(),
      auto_retry: retryCard.values(),
      watchdog: watchdogCard.values(),
      size: sizeCard.values(),
      reliability: reliabilityCard.values(),
      backup: backupCard.values(),
      sonar: sonarCard.values(),
      containers: containersCard.values(),
      local_models: localModelsCard.values(),
      mail: mailCard.values(),
      restarts: restartsCard.values(),
      controller: controllerCard.values(),
      approvals: approvalsCard.values(),
      contracts: contractsCard.values(),
      limits: limitsCard.values(),
      metrics_sharing: sharingCard.values(),
      identity: identityCard.values(),
      ...(pluginCards.active ? { plugin_settings: pluginCards.value() } : {}),
      isolate_agents: v.isolate_agents,
      failure_summary: v.failure_summary,
      step_env: v.step_env,
      sandbox: { ...c.sandbox, user_read: v.user_read, claude: sbxClaude.el.checked || undefined, docker_image: sbxImage.value.trim() || undefined, user_runs: sbxOff.el.checked ? "off" : "required" },
    };
    saveBtn.disabled = true;
    saveNote.setAttribute("class", "status");
    mount(saveNote, "Saving…");
    skills.busy(true);
    try {
      const saved = await api.saveConfig(next, version, why.value());
      why.clear();
      drawChanges();
      skills.busy(false);
      skills.showIssues([]);
      version = configVersion(saved) ?? version;
      skills.saved(next.skills);
      void loadUnused();
      void loadLibrary();
      hookSet = saved?.notify?.slack_webhook_set === true;
      mount(slackState, hookSet ? "set" : "not set");
      slack.value = "";
      slackRemove.el.checked = false;
      slackRemove.el.disabled = !hookSet;
      mount(err);
      if (poll) poll.refresh();
      else api.restartState().then(drawRestart).catch(() => {});
      markInvalid(Object.values(fieldsNow()));
      extra.restore(); // a list changed while the request ran can still be wrong
      askScf.restore();
      simpleCard.restore();
      deliveryCard.restore();
      policyCard.restore();
      promotionCard.restore();
      governorCard.restore();
      gateCard.restore();
      retryCard.restore();
      watchdogCard.restore();
      sizeCard.restore();
      reliabilityCard.restore();
      sonarCard.restore();
      containersCard.restore();
      localModelsCard.restore();
      mailCard.restore();
      restartsCard.restore();
      controllerCard.restore();
      approvalsCard.restore();
      contractsCard.restore();
      limitsCard.restore();
      sharingCard.restore();
      identityCard.restore();
      pluginCards.restore();
      void mail.refresh(); // on or off follows the saved mail server
      void refreshSharing(); // the Account settings button and the Today item follow the new value
      const unsure = unconfirmedWarning(saved);
      saveNote.setAttribute("class", unsure ? "status" : "status ok");
      mount(saveNote, `Saved at ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}${unsure ? `. Warning: ${unsure}` : ""}`);
      saveToast(saved, "Settings saved");
    } catch (e) {
      skills.busy(false);
      const issues = Array.isArray(e.data?.issues) ? e.data.issues : [];
      const unplaced = skills.showIssues(issues);
      const placed = issues.length - unplaced.length;
      const onlyCard = placed > 0 && unplaced.length === 0 && issues.length < 50;
      mount(err, h("div", { class: "errors", role: "alert" }, onlyCard ? "Not saved: see the messages in the Skills card." : e.message));
      const now = fieldsNow();
      // With structured issues, only the ones left in the banner name a hand-built control.
      // A path names its control directly (its last part is the key); the sentence is the fallback.
      const named = placed > 0 ? unplaced.map((i) => (typeof i?.path === "string" ? (Object.hasOwn(now, i.path) ? i.path : i.path.split(".").pop()) : undefined)).find((k) => k && Object.hasOwn(now, k)) : undefined;
      const text = placed > 0 ? unplaced.map((i) => `${i?.path ?? ""} ${i?.message ?? ""}`).join(" ") : e.message;
      markInvalid(Object.values(now), e.status === 409 || onlyCard ? undefined : now[named ?? fieldFor(text, SETTINGS_PAIRS)]);
      extra.restore();
      askScf.restore();
      simpleCard.restore();
      deliveryCard.restore();
      policyCard.restore();
      promotionCard.restore();
      governorCard.restore();
      gateCard.restore();
      retryCard.restore();
      watchdogCard.restore();
      sizeCard.restore();
      reliabilityCard.restore();
      sonarCard.restore();
      containersCard.restore();
      localModelsCard.restore();
      mailCard.restore();
      restartsCard.restore();
      controllerCard.restore();
      approvalsCard.restore();
      contractsCard.restore();
      limitsCard.restore();
      sharingCard.restore();
      identityCard.restore();
      pluginCards.restore();
      saveNote.setAttribute("class", "status bad");
      mount(saveNote, "Not saved.");
    } finally {
      saveBtn.disabled = false;
    }
  };

  mount(main, settingsPage({
    title: "Settings",
    status: h("span", { class: "muted" }, SETTINGS_LINE),
    actions: [h("span", { class: "muted mono" }, info.configPath), ...(readOnly ? [] : [h("span", { class: "spacer" }), why.node, saveNote, saveBtn])],
    notices: [err, restartSlot],
    sections: [
    section("Budget & capacity",
      hinted(limits.row, limits.el, hint("cost_limits", "Claude's and Codex's own usage limits still pause runs.")),
      h("div", { class: "grid" },
        f("Daily budget ($)", budget, hint("daily_budget_usd", `Spent today: $${info.spentToday.toFixed(2)}.`)),
        f("Daily cap per Simple project ($)", projectBudget, hint("simple_project_daily_budget_usd")),
        f("Runs at the same time", conc, hint("concurrency")),
        f("Slots for bug fixes (%)", bugShare, hint("bug_slots_percent")))),
    ...(governorCard.card ? [governorCard.card] : []),
    ...(localModelsCard.card ? [localModelsCard.card] : []),
    section("Redesign",
      hinted(redesign.row, redesign.el, hint("ui.redesign", "Off by default. Applies after you reload the page."))),
    section("Network",
      h("p", { class: "muted flush" }, "Who can reach this page. For other computers, use HTTPS through a proxy on this Mac (see the user guide)."),
      h("div", { class: "grid" },
        f("Listen on", listenSel, hint("server.listen", "0.0.0.0 and :: need an admin account.")),
        f("Allowed host names", hostsIn, hint("server.allowed_hosts", "Comma-separated, for example mymac.local.")),
        f("Public address", publicIn, hint("server.public_url", "Used for links in notifications and GitHub comments.")),
        f("Memory limit (MB)", memIn, hint("server.memory_limit_mb"))),
      hinted(insecure.row, insecure.el, hint("server.allow_insecure_http")),
      h("p", { class: "muted text-sm flush mt-4" }, "Warning: with plain HTTP, passwords and session cookies cross the network unencrypted. Use it only on a network you trust.")),
    section("Safety",
      f("Protected branches", protectedB, hint("protected_branches", "Comma-separated. Also turn on branch protection on GitHub.")),
      hinted(secrets.row, secrets.el, hint("secret_scan")),
      hinted(hotfix.row, hotfix.el, hint("hotfix_to_main")),
      hinted(selfUpdate.row, selfUpdate.el, hint("self_update.enabled")),
      f("Repository the Foundry may update from", selfRepo, hint("self_update.repo", "Needs one stop and start of the Foundry after upgrading.")),
      f("Update channel", selfChannel, hint("self_update.channel")),
      f("Tests of an update", selfTests, hint("self_update.tests")),
      hinted(sbxClaude.row, sbxClaude.el, hint("sandbox.claude")),
      hinted(sbxOff.row, sbxOff.el, hint("sandbox.user_runs", "Without the sandbox, a shell step of a user's run can read this Mac account's files.")),
      f("Docker image for sandboxed shell steps", sbxImage, hint("sandbox.docker_image", "Steps marked “Run in Docker” run in this image with only the workspace mounted.")),
      f("Keep the audit log for … days", auditDays, hint("audit.retention_days")),
      f("Move old runs to the archive after … days", archiveDays, hint("runs_archive_days"))),
    skills.el,
    ...extra.cards,
    ...(askScf.card ? [askScf.card] : []),
    ...(simpleCard.card ? [simpleCard.card] : []),
    ...(deliveryCard.card ? [deliveryCard.card] : []),
    deployTokenPanel({ readOnly }),
    ...(sonarCard.card ? [sonarCard.card] : []),
    ...(containersCard.card ? [containersCard.card] : []),
    sonarPanel({ readOnly }),
    ...(mailCard.card ? [mailCard.card] : []),
    mail.el,
    section("Notifications",
      hinted(macos.row, macos.el, hint("notify.macos")),
      h("p", { class: "muted text-sm mt-4 mb-10" },
        "Tells you only when something waits for you. ",
        info.clickThrough === true ? "A click opens the item." : info.clickThrough === false ? "Install terminal-notifier (brew install terminal-notifier) and restart to open the item with a click." : ""),
      hinted(successes.row, successes.el, hint("notify.successes")),
      h("div", { class: "grid" },
        f("At most one notification every … minutes", throttle, hint("notify.throttle_minutes")),
        f("Quiet hours from", quietFrom, hint("notify.quiet_hours.from", "Leave both empty for no quiet hours.")),
        f("Quiet hours to", quietTo, hint("notify.quiet_hours.to")),
        f("Daily summary at", summaryAt, hint("notify.daily_summary_at", "Empty: no summary."))),
      h("div", { class: "grid" },
        h("div", {},
          h("label", { class: "field" }, h("span", {}, "Slack webhook: ", slackState), slack, h("small", {}, hint("notify.slack_webhook", "Enter a new address to replace it; leave empty to keep it."))),
          slackRemove.row),
        f("Command", cmd, hint("notify.command"))),
      h("div", { class: "row" }, h("span", { class: "muted" }, "Run the command when a run is:"), on.map(([, x]) => x.row)),
      h("small", { class: "muted" }, hint("notify.on"))),
    section("Bot identity",
      h("p", { class: "muted flush" }, "By default commits and comments are made as you (your git config and gh login)."),
      h("div", { class: "grid" }, f("Commit author name", botName, hint("bot.name")), f("Commit author email", botEmail, hint("bot.email")), f("Env var with the bot's GitHub token", botToken, hint("bot.gh_token_env")))),
    section("GitHub App",
      h("div", { class: "grid" },
        f("App ID", appId, hint("github_app.app_id")),
        f("App name (slug)", appSlug, hint("github_app.slug", "Needed for the method “GitHub App” on My repositories.")),
        f("Private key file", keyPath, hint("github_app.private_key_path")),
        f("Installation ID (optional)", instId, hint("github_app.installation_id"))),
      h("p", { class: "muted flush" }, h("a", { href: "#/all-repos?method=github-app" }, "Repositories that use the app"))),
    ...(policyCard.card ? [policyCard.card] : []),
    ...(promotionCard.card ? [promotionCard.card] : []),
    ...(gateCard.card ? [gateCard.card] : []),
    promotionPanel({ readOnly }),
    ...(retryCard.card ? [retryCard.card] : []),
    ...(watchdogCard.card ? [watchdogCard.card] : []),
    ...(sizeCard.card ? [sizeCard.card] : []),
    ...(reliabilityCard.card ? [reliabilityCard.card] : []),
    ...(restartsCard.card ? [restartsCard.card] : []),
    ...(controllerCard.card ? [controllerCard.card] : []),
    ...(approvalsCard.card ? [approvalsCard.card] : []),
    ...(contractsCard.card ? [contractsCard.card] : []),
    ...(limitsCard.card ? [limitsCard.card] : []),
    ...(sharingCard.card ? [sharingCard.card] : []),
    ...(identityCard.card ? [identityCard.card] : []),
    ...pluginCards.cards,
    componentsPanel(),
    importPausedNotice({ readOnly }),
    installPanel({ readOnly }),
    dataSelectionPanel({ readOnly }),
    pluginsPanel(),
    ...(startup.length ? [startupSection(startup, section)] : []),
    changesBox,
    ],
  }));
  if (readOnly) lockReadOnly(main);
  drawChanges();
  return () => {
    left = true;
    poll?.stop();
    redrawn?.();
  };
}
