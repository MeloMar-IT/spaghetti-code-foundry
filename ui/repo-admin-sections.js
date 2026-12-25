// The admin part of the repository view (#/repos/:id): where an admin's record comes from, and the extra sections.
// Only the admin router imports this file, so a user's page never loads it.
import { repoRolesSection } from "./agent-roles.js";
import { api } from "./api.js";
import { confirmDialog, h, toast } from "./dom.js";
import { statusPill } from "./icons.js";
import { statusSummary } from "./kit/product.js";
import { reposChanged } from "./context.js";
import { ownerText, readyDialog, reviewRulesDialog, settingsDialog, transferDialog } from "./admin-repos.js";
import { repoWatcherDialog } from "./watcher-form.js";
import { toggleWatcher } from "./watcher-preview.js";
import { describeWatcher, watcherStateMark } from "./watchers.js";

/**
 * The source of the repository view for an admin: the record comes from the list of all accounts, with this repository's
 * watchers and the flows (a failed call for them only leaves them out). `me` is the signed-in account's id.
 */
export const adminSource = (me) => ({
  async load(id) {
    const [repos, all, flows] = await Promise.all([api.allRepos(), api.watchers().catch(() => null), api.flows().catch(() => [])]);
    const repo = repos.find((r) => r.id === id) ?? null;
    const foreign = !!repo && repo.owner !== me;
    return {
      repo, foreign, back: foreign ? { label: "Repositories", href: "#/all-repos" } : undefined,
      extra: { watchers: all && all.filter((w) => w.repoId === id), flows },
    };
  },
  foreign: (repo) => repo.owner !== me,
  back: (repo) => (repo.owner !== me ? { label: "Repositories", href: "#/all-repos" } : undefined),
  // the answer of "Generate a new key" is the public record: these keys are kept from the admin record
  keep: ["owner", "settings", "ready", "account", "watcherProblem", "offAppList", "sonar", "controller", "runDocker", "reviewRules"],
});

/** The SonarQube status of a repository (#1223) in plain words. `view` is the `sonar` of the admin row. */
export function sonarText(view) {
  switch (view?.state) {
    case "created": return `Project made (${view.key})`;
    case "failed": return `Not made: ${view.message}`;
    case "not-made": return "Not made yet: made at the next scan";
    case "off": return "Off";
    case "no-server": return "No server set in Settings";
    default: return "—";
  }
}

const list = (a) => (Array.isArray(a) && a.length ? a.join(", ") : "—");
const text = (s) => (String(s ?? "").trim() || "—");

/** The settings as they are now on the server, read at Save time so a section never sends old values of another section. */
const currentSettings = (id) => async () => {
  const r = (await api.allRepos()).find((x) => x.id === id);
  if (!r) throw new Error("This repository is gone. Reload the page.");
  return r.settings ?? {};
};

const editSettings = (ctx, name, only, title) =>
  ctx.once(name, async () => {
    ctx.setRepo(await settingsDialog(ctx.repo, { only, title, current: currentSettings(ctx.repo.id) }));
    return ctx.reload();
  });

const unavailable = (what) => h("p", { class: "muted" }, `${what} could not be loaded.`);

function branches(ctx) {
  const { repo, readOnly } = ctx;
  const s = repo.settings;
  if (!s) return unavailable("The settings");
  return [
    statusSummary({ label: "Branches", items: [
      { label: "Main branch", value: text(s.mainBranch) },
      { label: "Develop branch", value: text(s.developBranch) },
      { label: "Protected branches", value: list(s.protectedBranches) },
    ] }),
    readOnly ? null : h("div", { class: "row" },
      h("button", { "data-action": "branches", onClick: editSettings(ctx, "branches", ["mainBranch", "developBranch", "protectedBranches"], "Branches") }, "Edit")),
  ];
}

/** The switch for Docker for tests in run containers (#1240). Allow asks first; Turn off does not. */
function runDockerRow(ctx) {
  const { repo, readOnly } = ctx;
  const view = repo.runDocker;
  const act = (on) => ctx.once("run-docker-toggle", async () => {
    try {
      if (on) {
        const ok = await confirmDialog({ title: "Allow Docker for tests?", text: RUN_DOCKER_TRADE_OFF, confirm: "Allow Docker" });
        if (!ok) return undefined;
      }
      await api.setRepoRunDocker(repo.id, on);
    } catch (e) {
      toast(e.message, "error");
    }
    return ctx.reload();
  });
  return h("div", { class: "row", "data-run-docker": "" },
    "Docker for tests (run containers): ", h("span", { class: "muted" }, runDockerText(view)),
    readOnly || !view ? null : h("button", { class: "small", "data-action": "run-docker-toggle", onClick: act(!view.on) }, view.on ? "Turn off" : "Allow"),
    view?.on ? null : h("small", {}, " Off by default. Allowing it loosens the sandbox of those runs."));
}

function runSettings(ctx) {
  const { repo, readOnly } = ctx;
  const s = repo.settings;
  const ready = repo.ready;
  const pushable = repo.method === "local" && repo.hasRemote === true;
  return [
    s
      ? [
        statusSummary({ label: "Run settings", items: [
          { label: "Kind", value: s.kind === "skill-library" ? "Skill library" : "Code" },
          { label: "Test command", value: text(s.testCommand) },
          { label: "Docs to update", value: list(s.docs) },
          { label: "Decides technical questions", value: s.questions?.decide_technical === false ? "No — asks every question" : "Yes" },
          ...(pushable ? [{ label: "Also push to the remote", value: s.pushRemote === true ? "Yes" : "No" }] : []),
          { label: "Service accounts", value: s.services === "none" ? "Closed" : "Allowed" },
          { label: "Bot pull requests", value: s.bot_prs === "close" ? "Close" : s.bot_prs === "keep" ? "Keep" : "Ask" },
          { label: "SonarQube", value: sonarText(repo.sonar), ...(repo.sonar?.state === "failed" ? { tone: "warn" } : {}) },
          { label: "Draft on new SonarQube findings", value: s.sonar_draft === "on" ? "On" : "Off" },
        ] }),
        readOnly ? null : h("div", { class: "row" },
          h("button", { "data-action": "run-settings", onClick: editSettings(ctx, "run-settings", ["kind", "testCommand", "docs", "decideTechnical", "servicesNone", "botPrs", "sonar", "sonarDraft",...(pushable ? ["pushRemote"] : [])], "Run settings") }, "Edit")),
        runDockerRow(ctx),
      ]
      : unavailable("The settings"),
    h("div", { class: "field mt-6" },
      h("strong", {}, "Definition of Ready", ready?.isDefault ? " (default)" : ""),
      ready ? h("ol", {}, (ready.items ?? []).map((i) => h("li", {}, i.text))) : unavailable("The Definition of Ready")),
    ready && !readOnly
      ? h("div", { class: "row" }, h("button", { "data-action": "ready-edit", onClick: ctx.once("ready-edit", async () => {
        ctx.setRepo(await readyDialog(ctx.repo));
        return ctx.reload();
      }) }, "Edit Definition of Ready"))
      : null,
  ];
}

function releaseRecipe(ctx) {
  const { repo, readOnly } = ctx;
  const s = repo.settings;
  if (!s) return unavailable("The settings");
  return [
    s.releaseRecipe ? h("pre", { class: "mono" }, s.releaseRecipe) : h("p", { class: "muted" }, "None stored. release-build reads .factory/release-build.yaml from the commit."),
    h("small", {}, "A .factory/release-build.yaml in the built commit wins over this."),
    readOnly ? null : h("div", { class: "row" },
      h("button", { "data-action": "release-recipe", onClick: editSettings(ctx, "release-recipe", ["releaseRecipe"], "Release recipe") }, "Edit")),
  ];
}

function releaseTag(ctx) {
  const { repo, readOnly } = ctx;
  const s = repo.settings;
  if (!s) return unavailable("The settings");
  return [
    h("p", { class: "mono" }, s.release_tag || "release-{date} (default)"),
    h("small", {}, "The name of each release tag. A taken name is never moved: the next number is used."),
    readOnly ? null : h("div", { class: "row" },
      h("button", { "data-action": "release-tag", onClick: editSettings(ctx, "release-tag", ["release_tag"], "Release tag") }, "Edit")),
  ];
}

/** The review rules of the repository (#1733), for the pr-review flow. `repo.reviewRules` is text, null (none) or missing (could not be read). */
function reviewRules(ctx) {
  const { repo, readOnly } = ctx;
  if (repo.reviewRules === undefined) return unavailable("The review rules");
  return [
    repo.reviewRules ? h("pre", { class: "mono" }, repo.reviewRules) : h("p", { class: "muted" }, "None. Reviews of pull requests use the team's rules and the CLAUDE.md and AGENTS.md of the base branch."),
    h("small", {}, "These come last: they win over the team's rules and the CLAUDE.md and AGENTS.md of the base branch. The pull request's own files never count."),
    readOnly ? null : h("div", { class: "row" },
      h("button", { "data-action": "review-rules", onClick: ctx.once("review-rules", async () => {
        const saved = await reviewRulesDialog(repo);
        if (saved === undefined) return undefined;
        return ctx.reload();
      }) }, "Edit")),
  ];
}

/** What turning on Docker for tests means (the same words as RUN_DOCKER_TRADE_OFF on the server). */
export const RUN_DOCKER_TRADE_OFF =
  "Runs of this repository get a Docker of their own inside their run container, removed with the run. To run it, their sandbox is loosened: no seccomp or AppArmor profile, and the rights to map users. The host's Docker is never shared. It works only when containers.runs is on and the image has rootless Docker.";

/** The "Docker for tests" line of a repository (#1240). `view` is the `runDocker` of the admin row. */
export function runDockerText(view) {
  if (!view) return "could not be read";
  return view.on ? "On: its run containers get a Docker of their own" : "Off";
}

/** The controller line of a repository (#1317). `view` is the `controller` of the admin row. */
export function controllerText(view) {
  if (!view) return "could not be read";
  if (!view.foundryOn) return "off for the whole Foundry (Settings › Controller)";
  if (view.on) return "on: it may change these watchers' settings by itself, within its limits";
  return "off for this repository";
}

function watchers(ctx) {
  const { repo, readOnly, extra } = ctx;
  if (repo.watcherProblem) return h("p", { class: "status bad" }, repo.watcherProblem);
  if (extra.watchers === null) {
    return h("div", { class: "row" }, h("span", { class: "muted" }, "The watchers could not be loaded."),
      h("button", { class: "small", "data-action": "watchers-retry", onClick: ctx.once("watchers-retry", () => ctx.reload()) }, "Retry"));
  }
  const flows = extra.flows;
  // a failed call shows the server's sentence as it is; the view is drawn again either way
  const run = (name, fn) => ctx.once(name, async () => {
    try {
      await fn();
    } catch (e) {
      toast(e.message, "error");
    }
    return ctx.reload();
  });
  const row = (w) => h("div", { class: "row", "data-watcher": w.id },
    h("a", { class: "mono", href: "#/watchers/" + encodeURIComponent(w.id) }, w.id),
    watcherStateMark(w), describeWatcher(w),
    w.problem ? h("span", { class: "status bad" }, w.problem) : null,
    readOnly ? null : [
      h("button", { class: "small", "data-action": `watcher-toggle-${w.id}`, onClick: run(`watcher-toggle-${w.id}`, () => toggleWatcher(api, repo.id, w)) },
        w.enabled ? "Disable" : "Enable"),
      h("button", { class: "small", "data-action": `watcher-edit-${w.id}`, onClick: run(`watcher-edit-${w.id}`, () => repoWatcherDialog({ repos: [repo], flows, existing: w })) }, "Edit"),
      h("button", { class: "small danger", "data-action": `watcher-delete-${w.id}`, onClick: run(`watcher-delete-${w.id}`, async () => {
        const ok = await confirmDialog({ title: `Delete watcher ${w.id}?`, text: "The watcher stops checking. You can add it again later.", confirm: "Delete watcher" });
        if (!ok) return;
        await api.removeRepoWatcher(repo.id, w.id);
        toast("Deleted");
      }) }, "Delete"),
    ]);
  const cs = repo.controller;
  return [
    extra.watchers.length ? extra.watchers.map(row) : h("p", { class: "muted" }, "No watchers yet."),
    h("div", { class: "row", "data-controller": "" },
      "Controller: ", h("span", { class: "muted" }, controllerText(cs)),
      readOnly || !cs ? null : h("button", { class: "small", "data-action": "controller-toggle", onClick: run("controller-toggle", async () => {
        await api.setRepoController(repo.id, !cs.on);
      }) }, cs.on ? "Turn off" : "Turn on")),
    readOnly ? null : h("div", { class: "row" },
      h("button", { "data-action": "watcher-add", onClick: run("watcher-add", () => repoWatcherDialog({ repos: [repo], flows, existing: null })) }, "+ Add watcher")),
  ];
}

const transfer = (ctx) => {
  const { repo, readOnly } = ctx;
  if (readOnly) return null;
  return h("div", { class: "row" }, "Owner: ", ownerText(repo),
    repo.account?.status === "blocked" ? [" ", statusPill("danger", "blocked")] : null,
    h("button", { class: "danger", "data-action": "transfer", onClick: ctx.once("transfer", async () => {
      ctx.setRepo(await transferDialog(repo));
      void reposChanged();
      return ctx.reload();
    }) }, "Transfer"));
};

/** `base` (the sections of the view) with Branches, Run settings and Watchers before the danger section, and Transfer in it. */
export function adminSections(base) {
  const at = base.findIndex((s) => s.id === "danger");
  const show = (ctx) => !!ctx.extra;
  const added = [
    { id: "branches", title: "Branches", show, draw: branches },
    { id: "run-settings", title: "Run settings", show, draw: runSettings },
    { id: "agent-roles", title: "Coder and reviewer", show, draw: repoRolesSection },
    { id: "release-recipe", title: "Release recipe", show, draw: releaseRecipe },
    { id: "release-tag", title: "Release tag", show, draw: releaseTag },
    { id: "review-rules", title: "Review rules", show, draw: reviewRules },
    { id: "watchers", title: "Watchers", show, draw: watchers },
  ];
  return base.flatMap((s, i) => (i === at ? [...added, { ...s, draw: (ctx) => [s.draw(ctx), transfer(ctx)] }] : [s]));
}
