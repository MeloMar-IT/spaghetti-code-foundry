---
title: "Features"
lead: "Everything the Foundry does, from the first label on an issue to the daily release, with screenshots of the real app."
description: "What Spaghetti Code Foundry does: issue-to-merge automation, plans you can check, a Simple view, Claude Code and Codex, flows, safety and costs."
---

The pictures on this page are made from test data: the repository `acme/app`, the accounts Test Admin and Ann, and
runs named "Seeded … run".

## One web app, three views

In the default layout, **Hearth**, every page has the same frame: a sidebar on the left and a top bar. The sidebar has five places: **Today**,
**Changes**, **Ideas**, **Releases** and **Help**. **+ New change** in the top bar is the one main button. Pick your
view with the view buttons in the top bar, or in the account menu:

- **Simple** for people who are not developers: your projects in plain words, questions as cards, results to check.
  No logs, costs, models, branches or flow names.
- **Advanced** adds the list of changes, ideas, releases and your repositories.
- **Admin** adds the board, flows and administration.

![Today in the Admin view: what needs you, what is running, what finished](../../docs/images/home.png)

A **change** is one piece of work: a story, built by a run of a flow. **Today** shows first what waits for you, with
one button each, then four counters, what is being built now and what finished.

How-to: [follow your work on Today and the board](/how-to/board/) · guide:
[Simple, Advanced and Admin view](/guide/#simple-advanced-and-admin-view)

## Ask for a change in your own words

**+ New change** opens one box: "What would you like to change?". Write it in your own words and press **Make a
plan**. The Foundry asks its questions first, then shows its plan. No flow is needed; the flow and its fields wait
under **Advanced** for those who want them.

![The Start work page, opened with + New change](../../docs/images/new-change.png)

In the Simple view, **Ask for a change** on a project page does the same, and you can add up to five pictures to
show what you mean. The architect reads the pictures with your words. Each part of the change comes back as a card,
"This is what I understood: …". Press **Yes, build this**, or **Not now** to keep it for later.

## From issue to merged code

Put one label, `Factory_go`, on an issue or a whole epic. The Foundry asks its questions up front, then builds each
change in dependency order: plan, review of the plan, code, tests, code review, docs, merge. Changes that are too big
are split into smaller ones, and you can follow every step on the issue itself.

- **Questions first.** Open questions are asked before any code is written. Reply with your answers, or with
  `/defaults` to take the recommendations.
- **Risk-gated plans.** Every plan gets a risk score from 0 to 100. Above the threshold, the plan waits for your
  `/approve` or `/reject`.
- **Gitflow.** Each change on its own feature branch, merged into `develop` when it is done. Once a day, one pull
  request from `develop` to `main` for you to merge.

How-to: [let the Foundry build your GitHub issues](/how-to/github-issues/) ·
[answer questions and approve plans](/how-to/approve-and-answer/) · [hand it an epic](/how-to/split-epic/)

## A repository change only you may make

Sometimes a story needs something an agent may not do, such as taking a generated file out of git. Its question then
names the exact commands. You see the repository, the branch, the commands and the files they change, and **Run it**
makes one commit on `develop` or a feature branch and starts the story again. Only the owner of the repository's
watcher can press it, and `main` is never touched.

Guide: [a repository change a story needs](/guide/#a-repository-change-a-story-needs)

## A change, step by step

A change in progress shows five phases: **Understand**, **Plan**, **Build**, **Check** and **Deliver**, with one
sentence on what happens now. Three tabs hold the rest: **Progress** (the task, the acceptance criteria and the
questions), **What changed** (the diff) and **Details** (steps, evidence, skills and the live log).

![One change in the Simple view](../../docs/images/user-change.png)

![Answering the Foundry's questions in the Simple view](../../docs/images/user-questions.png)

![What changed: the diff of a change](../../docs/images/run-diff.png)

![Details › Steps: the timeline of a change, with an agent step open](../../docs/images/run-steps.png)

How-to: [resume, retry or approve a run](/how-to/resume-run/)

## Plans you can check

The Foundry tells you what it understood and lets you check what it made:

- **Asked and assumed.** The plan keeps what you asked apart from what it assumed itself, such as a file location or
  a default value. The change page shows both under **Your request**. **Change this** on an assumption sends your
  correction, and the Foundry plans again.
- **Checks to try.** The plan writes two to four checks a person can try, each with **Try** and **Expect**. Mark each
  one **Works** or **Not quite**. **Not quite** asks "What did you see?" and sends the change back with your
  sentence. You can add checks of your own, and they are shown again in the next round.
- **Safe points.** A project lists its recent versions that worked: the time, the changes in them and who started
  them. **Restore** first shows what would be taken back and what a restore does not undo, then opens a normal change
  that goes back to that version, with its tests and review. Nothing is reset or force-pushed.

![A change waiting for a decision, with Approve and Reject in its header](../../docs/images/run-waiting.png)

Guide: [checks to try](/guide/#checks-to-try) · [safe points](/guide/#safe-points) ·
[restore a safe point](/guide/#restore-a-safe-point)

## Not only for developers

The **Simple** view shows your work per project, in plain words. **Today** has **What do you want to build?** with
one **Start** button, the things that need you, what is running and your projects. A project page says what you need
to do, what is being made, and has **Try it** to start the app and see it.

![Today in the Simple view of a user](../../docs/images/user-home.png)

**Get started** is a step-by-step guide for a first project: check the computer, set up Claude and Codex, choose a
starter (a website, a web app or a small tool), say what it is for, and read the plan before it is built. An admin
can invite someone with a **Simple account**: their set-password link opens the guide after the first sign-in.

The **Help** page explains the Foundry's words in plain language, with short how-tos and who to ask.

![The Help page](../../docs/images/help.png)

Guide: [Simple: My projects](/guide/#simple-my-projects-and-the-project-page) ·
[Simple: Get started](/guide/#simple-get-started)

## Ask Foundry

**Ask Foundry** is the help assistant in the app. Ask in your own words how the Foundry works, what your work is
doing or why something does not work. A reply names its sources and how sure it is. An admin switches it on, and by
default it only reads and explains. With actions switched on too, it can propose a change, and nothing happens until
you review and confirm it. For example:

- **Watch a run.** When the run ends, the result appears in your conversation; after a failure it looks into the cause.
- **Fix the workspace of a stuck run** (admins, on their own runs): install packages, make missing images or build
  again. A short list of commands is allowed, they run in a sandbox, and you see what they change before they run.
- **Make a one-off repository change** that a story asks for.

An admin can also let it carry out a plain order such as "resume it" without the extra press. This is off by default,
covers only resuming a failed run, restarting a failed story and watching a run, and is written to the audit log.

![The Ask Foundry panel, opened with Ask Foundry](../../docs/images/ask.png)

How-to: [ask Foundry for help](/how-to/ask-scf/)

## Ten layouts, your choice

**Hearth** is the default layout. **Appearance** also offers **Launchpad**, **Storyboard**, **Workbench**,
**Studio**, **Fieldnotes**, **Signal**, **Playroom**, **Concierge** and **Atlas**, and **Current**, the interface
without a layout. A layout changes the navigation and how Today, a change and the Administration overview are
arranged. Pages, actions and permissions stay the same.

It also sets the theme (System, Light or Dark), the density and the look: **Calm**, **Midnight**, **Friendly**,
**Editorial** or **Bento**. A layout shows its own colours and type unless you choose **My look**. With **Current**,
the look also picks how Today is arranged in the Simple view: cards, a list or tiles. The choice is kept per person.

![The five looks side by side, in the Current interface: Calm, Midnight, Friendly, Editorial and Bento](../../docs/images/looks.png)

## Ideas and releases

**Ideas** turns a rough idea, or an existing issue, into changes that are ready to build. An AI architect reads your
repository, asks the questions that matter, suggests text for each draft and checks it against your Definition of
Ready. You publish the changes when they are ready.

![The Ideas page with the list of sessions](../../docs/images/ideas.png)

**Releases** shows how far each epic is, how it grew, what holds it up and when it will most likely be finished.

![The Epics page: progress and expected finish of each epic](../../docs/images/releases.png)

![One epic: expected finish, how the forecast moved and the stories in build order](../../docs/images/epic.png)

How-to: [refine ideas into stories](/how-to/refine-ideas/) · [hand it an epic](/how-to/split-epic/)

## Several changes at once

Runs lock the parts of the code they change, so changes in different areas are built in parallel without merge
conflicts. Changes that depend on each other wait for each other. In the Admin view the **Board** shows where every
change is, who has the next move and why.

![The board of a repository](../../docs/images/board.png)

## Less waiting for tests

- **Only the affected tests.** Before a change is merged, the Foundry runs the tests the change affects (vitest, jest
  and pytest). When in doubt, or with another test runner, it runs them all.
- **Tested together.** Changes that wait to merge into `develop` at the same time are merged together and get one run
  of the full tests. If that fails, the Foundry finds the change that breaks it and lets the others go on. Nothing
  reaches `develop` without a full test run.
- **Tests that fail only on a busy machine** are quarantined, with a limit, and get a repair story. They stop blocking
  a story's own test steps for a while, but still count on the merge with `develop`. Security, sign-in, delivery and
  merge tests are never quarantined.
- **Tests on GitHub.** A repository on GitHub with an Actions workflow for `ci/**` branches runs its full tests on
  GitHub's machines. When GitHub cannot answer, they run here.

Guide: [how the gitflow pipeline tests](/guide/#branches-gitflow-recommended-or-one-rolling-pull-request)

## Two agents, any model

Steps run on Claude Code or OpenAI's Codex CLI, on Anthropic, OpenAI or local models such as Ollama and LM Studio.
The shipped flows let one vendor's model review the other's work. Routing rules pick the model per step, with
fallbacks when a model hits a limit. The **Setup check** says what this computer still needs, and **Claude and
Codex** asks six plain questions and sets the Foundry up from your answers.

![The Setup check: what this computer still needs](../../docs/images/setup-check.png)

![The Models page: coding agents, providers and routing rules](../../docs/images/models.png)

How-to: [choose models and routing](/how-to/models-and-routing/) · guide: [setup check](/guide/#setup-check)

## Your own flows

Work is described as **flows**: YAML pipelines of agent steps, shell steps, approvals and branches. Edit them
visually or as YAML, reuse steps from the block library, or give the [flow format reference](/flow-format/) to any
AI assistant and let it write one. `scf validate` checks the result.

![The flow editor](../../docs/images/flows.png)

![A flow as YAML](../../docs/images/flow-yaml.png)

![The block library](../../docs/images/library.png)

How-to: [write your own flow](/how-to/write-a-flow/)

## Watchers: work that starts by itself

A watcher starts a flow from a GitHub issue that gets a label, a review comment on a pull request, a red CI build or a
schedule. The Foundry also watches itself: a monitor reports problems with the Foundry, and an optional self-repair
loop turns them into bug changes. The **Problems** page shows what the monitor found and what happens to each finding.

![Watchers](../../docs/images/watchers.png)

![The Problems page: the monitor's sentence, the findings with their state, and the detectors](../../docs/images/problems.png)

Setting up a watcher is short. **Quick setup** asks three questions, or you pick **Careful**, **Normal** or **Fast**.
**Save watcher** shows a preview of the change before anything is saved. **Check my setup** looks for wrong or risky
values, every change of a watcher is kept under **Recent changes** with **Undo**, and the **Trends** page shows whether
a change helped.

How-to: [check and tune a watcher](/how-to/tune-a-watcher/)

Guide: [the Problems page](/guide/#the-problems-page)

## Projects without GitHub

A local project is a git repository on your own machine. The Foundry plans, builds, tests, reviews and merges its
changes without GitHub, and nothing leaves the machine unless you turn on pushing. **Make this version final** turns
the tested `develop` into a release on `main`. When you are ready, an admin can move the project to GitHub.

Guide: [local projects](/guide/#local-projects) · [move a local project to GitHub](/guide/#move-a-local-project-to-github)

## Accounts, roles and teams

An admin makes flows, watchers and settings. Users run the flows the admin published, on their own repositories, and
see only their own work. Each repository can have its own sign-in: a fine-grained token, a deploy key or the GitHub
App.

![My repositories](../../docs/images/repos.png)

- **Workspaces** keep teams apart on one shared Mac or Linux server. Each team sees only its own repositories and runs. Every step of
  a team's run is sandboxed, never uses the machine's GitHub login, and reaches only the hosts it is allowed to.
  Each workspace can have its own limits, and free slots are shared fairly between teams.
- **Your own account system.** A plugin can connect an identity provider: sign-in, role and workspace then come from
  your own accounts, with one local admin for emergency sign-in.

![The Users page](../../docs/images/users.png)

How-to: [invite users and set roles](/how-to/users-and-roles/) · [connect a repository](/how-to/connect-repository/) ·
guide: [workspaces](/guide/#workspaces) · [plugins](/guide/#plugins)

## Safe by default

Every run works in its own copy of the code. Pushes to protected branches and pushes that contain secrets are
blocked. Add approval steps, budgets and sandboxing where you want them. The [security page](/security/) describes
the threat model.

**Autonomy levels** set how far a run may go, per repository and per flow: from `observe` (read only) to
`delivery-handoff` (push and pull requests). A level goes up only through a promotion gate, and the Foundry can lower
it by itself after a critical finding.

![The Autonomy page: the level and gate of each repository and flow](../../docs/images/autonomy.png)

How-to: [keep your code and secrets safe](/how-to/safety/) · guide: [autonomy levels](/guide/#autonomy-levels)

## Skills that help, measured

Skills give the agents knowledge of your languages and tools. The Foundry picks them for each run. Open-source skill
libraries are added as reviewed sources: imported into quarantine, scanned, checked for their licence and evaluated
before use. A new skill can be written by the Foundry itself, and `scf skills effect` measures whether it changes
what an agent does: it runs the same tasks with and without the skill. A skill that does not help gets an issue to
improve it.

How-to: [use the skill library](/how-to/skills-library/) · guide: [write a skill](/guide/#write-a-skill) ·
[skill library sources](/guide/7-settings-and-safety/skill-library-sources/) ·
[measure the effect of a skill](/guide/#measure-the-effect-of-a-skill)

## Costs you can see

The dashboard shows what runs cost, how often they succeed and where time goes. Budgets per run and per day keep
spending in bounds, and so do limits per issue (with its split parts and retries), per month, per project and per
workspace. Evals compare flows and models on the same sample tasks. The **Overview** page of Administration shows
what needs attention on one page: problems, the queue, watchers, limits and the load of the machine.

![The Overview page of Administration, with its tiles and cards](../../docs/images/operations.png)

![The Dashboard with spend, success rate and the cost per day](../../docs/images/dashboard.png)

How-to: [control costs](/how-to/costs/) · guide:
[spending limits per issue and per month](/guide/#spending-limits-per-issue-and-per-month)

## How reliable it was this week

Every Monday the Foundry writes a short report for admins: each reliability target against the week before, the
incidents, the slowest and most failing tests and the cost of a finished story. It shows on the **Overview** page and
in the daily digest. A rollback, a server that did not answer, a red `main` or a target far out of budget is sent at
once, on the channels you set up.

Guide: [the weekly reliability report](/guide/#the-weekly-reliability-report-and-urgent-alerts)

## Move and back up

- **A new computer.** Export your data to one file and import it on the new one, with a dry run first. A check lists
  what a file cannot carry, such as tools and sign-ins. Nothing starts until you confirm, and the old computer can be
  retired so two Foundries do not work on the same repositories.
- **Scheduled backups.** Set a folder, and the Foundry writes a backup there by itself. Secrets are left out unless
  you give a passphrase file, which encrypts the backup.
- **Restore drills.** Once a week it checks the newest backup with a trial import that writes nothing, and reports a
  failure.

Guide: [import a bundle](/guide/#import-a-bundle) · [scheduled backups](/guide/#scheduled-backups-and-the-restore-drill) ·
[only one active install](/guide/#only-one-active-install)

## SonarQube on your repositories

The Foundry scans your repositories with your own SonarQube Community server. The daily release scans `develop` and
lists the findings in the release pull request. Claude fixes them in small batches, and a guard, the tests, a new scan
and a Codex review decide what is kept. A Medium finding stays open only when Claude and Codex both say SonarQube is
wrong, and the reason is written to `docs/SONAR_EXCEPTIONS.md`.

Guide: [SonarQube](/guide/#sonarqube) · How-to: [scan and fix with SonarQube](/how-to/sonarqube/)

## How the Foundry's own code is checked

The maintainers scan the Foundry's own code with SonarQube Community, run locally in Docker. The findings of a full
scan were fixed, or reviewed and left on purpose, and the coding rules learned from them are given to the agents that
work on the Foundry. That scan is run by hand, not in CI. The Foundry can scan your own repositories too: see
[SonarQube on your repositories](#sonarqube-on-your-repositories).

## Everything from the command line

Everything the web interface does is also a command: `scf login`, then for example `scf runs list` or
`scf turn list`. `scf doctor --simple` runs the setup check in a terminal. The Foundry can run as a service (macOS or
Linux) and update itself when you merge a release.

How-to: [use the command line](/how-to/command-line/) · [keep it running as a service](/how-to/run-as-service/)
