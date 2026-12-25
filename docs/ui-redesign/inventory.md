# Inventory of every screen

Read from the code at commit `27479e3`. Nothing here was measured in a browser. Dialogs are in `dialogs.md`.

How to read it:

- A route is a hash the router draws. List and detail routes have their own rows because they draw different pages.
- **Audience** comes from display routing, not from `RULES` in `src/server/permissions.ts` (that decides who may call an API route). `enterDisplay` in `ui/auth.js` sends an account to the display of its role. A hash is kept only when the user display has that page (`USER_HASH`, `ui/auth.js:223`). So "admin display only" means a user who opens it lands on `/user/`.
- **API handlers** are the files in `src/server/` that answer the `ui/api.js` calls the module makes. The order that decides who answers is the `ROUTES` array in `src/server/server.ts:112`. Handlers other than `api-*.ts` are named by file. `permissions.ts` is only the check, not a handler.
- Pain points cite a count or a `file:line`. They are judgement; the counts can be repeated with the commands under "Inline styles" and in `dialogs.md`.

## Admin display

The page at `/`. 27 route rows (23 sections in `route()` at `ui/app.js:75` and 4 detail forms).

| Route | Nav label | UI module | Renderer | API handlers | Audience | Primary task | Primary action | Pain points |
|---|---|---|---|---|---|---|---|---|
| `#/home` | Home | `ui/turn.js`, `ui/turn-act.js` | `renderYourTurn` | `your-turn.ts`, `turn-actions.ts`, `api-admin.ts` (tick) | admin display only | Answer, approve, reject or retry what waits for the owner | Show questions / Show plan / Retry (button per item) | Answers by dialog (5 kinds in `dialogs.md`); a second run list next to Runs; polls every 5 s (`turn.js:166`) and every 30 s for the badge (`turn.js:52`) |
| `#/board` | Board | `ui/board.js` | `renderBoard(main, arg)` | `board.ts`, `api-admin.ts` (tick) | admin display only | See where every story of one repository is | Pick a repository, then read the columns | Status shown here again (see F1); polls every 5 s (`board.js:156`) |
| `#/board/:id` | — | `ui/board.js` | `renderBoard(main, arg)` | `board.ts` | admin display only | Same board for the repository in the address | Read the columns | Same module as the list; the repository id is the only difference |
| `#/epics` | Epics | `ui/epics.js` | `renderEpics` | `api-epics.ts` | admin and user | See how far each epic is | Pick a repository | Shared with the user display |
| `#/epics/:id` | — | `ui/epic-page.js` | `renderEpic` | `api-epics.ts` | admin and user | See one epic: stories, chains, chart, pace, critical path, forecast and how it moved | Refresh | Sections as cards; the chain graph scrolls in its own box |
| `#/product-faults` | — | `ui/product-fault.js` | `renderProductFaultList` | `api-product-faults.ts` | admin and user | See the faults a product reported for one repository, and the bug story made for each | Open a fault | Reached by address (`?repo=owner/name`) and by link; no nav entry |
| `#/campaigns` | Campaigns | `ui/campaigns.js` | `renderCampaigns` | `api-campaigns.ts` | admin and user | See the campaigns you may see and make a new one | Create campaign | Shared with the user display; rows are cards |
| `#/campaigns/:id` | — | `ui/campaigns.js` | `renderCampaign` | `api-campaigns.ts` | admin and user | See one campaign: state, counts, spend, one row per repository; approve or start | Approve | Sections as cards; rows are cards |
| `#/refinement` | Refinement | `ui/refinement.js` | `renderRefinement` (list) | `api-refinement.ts` | both displays | Find or start a refinement session | New session | Shares the renderer with the user display via `{ admin }`; 9 buttons in one module |
| `#/refinement/:id` | — | `ui/refinement.js`, `refinement-workspace.js`, `refinement-draft.js` (709 lines), `-talk.js`, `-suggest.js`, `-ready.js`, `-impact.js`, `-remarks.js` | `renderRefinement` (session) | `api-refinement.ts`, `api-refinement-publish.ts` | both displays | Turn an idea into story drafts and publish them | Ask the architect, answer, edit drafts | Longest page: 7 modules, 6 modal call sites, 6 native confirms; `refinement-draft.js` alone is 709 lines |
| `#/flows` | Flows | `ui/app.js` | `welcome()` | `api-flows.ts` (list), `api-admin.ts` (info) | admin display only | Start a flow: draft with Claude or blank; also the default page | Draft flow with Claude / Blank flow | The same two buttons are in the sidebar on every admin page (`app.js:78-79`) |
| `#/flows/:name` | — | `ui/app.js` (route), `ui/flow-page.js`, `ui/flow-shell.js`, `ui/flow-state.js`, `ui/editor.js`, `ui/graph.js`, `ui/step-types.js`, `ui/fields.js` | `openFlow` | `api-flows.ts`, `api-runs.ts` (run), `api-admin.ts` (info) | admin display only | Edit, validate, save and run one flow | Save (also Ctrl/Cmd+S, `app.js:432`) | no inline styles in the editor files (the 18 of `editor.js` moved to classes in #360); leaving with unsaved changes asks by native `confirm` (`app.js:90`) |
| `#/new` | — | `ui/app.js` (route), `ui/flow-page.js`, `ui/flow-shell.js`, `ui/flow-state.js` | `openNew` | `api-flows.ts` | admin display only | Write a new flow | Save | Nav highlights Flows (`app.js:390`); same editor as `#/flows/:name` |
| `#/library` | Library | `ui/library.js` | `renderLibrary` | `api-flows.ts` (blocks) | admin display only | Browse, save and delete reusable step blocks | Insert from library / Save step as block | A third entry point to flow editing (F8); 2 native confirms |
| `#/start` | Start work | `ui/user/start.js` | `renderStart` with `admin: true` | `api-flows.ts`, `api-repos.ts`, `api-runs.ts` | both displays | Start a run of a published flow on a repository | Start | The user page drawn for the admin (`app.js:410-417`); needs a published flow (`NO_FLOWS_ADMIN`) |
| `#/change/:id` | — | `ui/simple-change.js` | `renderSimpleChange` | `api-changes.ts` | both displays | Open the change request that "Make a plan" made at `#/start` | Send my answers / Yes, build this / Not now | The user page drawn for the admin (`app.js`, section `change`); the project is one of the admin's own repositories |
| `#/setup` | Setup check | `ui/setup-check.js` | `renderSetupCheck` | `api-admin.ts` (`setup-check`) | both displays (admin only sees the result) | See whether git, Claude Code, Codex and their sign-ins are ready on this computer | Check again | No input fields; a user or a preview gets a plain card |
| `#/help` | Help | `ui/simple.js` | `renderSimpleHelp` | `api-auth.ts` (`me/view`) | both displays | Read what the Foundry's words mean and who to ask | none | No input fields; the sidebar link of every view |
| `#/agents` | Claude and Codex | `ui/onboarding-agents.js`, `ui/onboarding-agents-model.js` | `renderOnboardingAgents` | `api-onboarding.ts` (`onboarding/agents`, `sign-in`, `test-call`), `api-admin.ts` (`setup-check`) | both displays (admin only sees the questions) | Answer questions about Claude Code and Codex, sign in and test them, and save the settings they give | Pick an answer / Sign in / Test / Change | No input fields; a user or a preview gets a plain card; replacing hand-set settings asks with `confirmDialog` |
| `#/runs` | Runs | `ui/runs.js` | `renderRunsList` | `api-runs.ts`, `api-users.ts` (owner filter) | both displays | Find a run | Open a run (link) | Named "My runs" on the user display for the same hash; own list implementation (F3) |
| `#/runs/:id` | — | `ui/runs.js` | `renderRunDetail` | `api-runs.ts` (incl. event stream) | both displays | Follow one run, approve, cancel, re-run | Approve / Cancel / Re-run (by step) | Approve and Reject use `decisionDialog`; Cancel and Re-run use `confirmDialog` (`ui/run-dialogs.js`) |
| `#/repos` | My repositories | `ui/repos.js` | `renderRepos` | `api-repos.ts` | both displays | Add and manage the owner's own repositories | Add repository | One of three repository pages (F2) |
| `#/repos/:id` | — | `ui/repo-view.js` | `renderRepo` | `api-repos.ts` | both displays | See one repository: overview, connection, dangerous actions; for an admin also branches, run settings, watchers and transfer (`ui/repo-admin-sections.js`) | Test connection / Change authentication; Generate a new key / Remove; admin: Edit, Edit Definition of Ready, Add watcher, Transfer | Sections as cards; `NO_REPO` for an unknown id; a repository of another account has no Change authentication, Remove or new key |
| `#/all-repos` | All repositories | `ui/admin-repos.js` (`ALL_SCOPE`), `ui/repos.js` | `renderAllRepos` (calls `renderRepos`) | `api-repos.ts` (`/api/admin/repos`) | admin display only | See the repositories of all accounts, with the Mine / All switch | Test connection; Open | Same list as Mine with an Owner column; settings, Definition of Ready and Transfer moved to `#/repos/:id` |
| `#/credentials` | Credentials | `ui/admin-credentials.js` | `renderCredentials` | `api-credentials.ts` | admin display only | Read the stored credentials of all accounts | Read the table | Read-only, 40 lines; fits as a column of the repository page (F2) |
| `#/ai-accounts` | AI accounts | `ui/admin-ai-accounts.js`, `ui/user-ai-account.js` | `renderAiAccounts` | `api-ai-accounts.ts` | admin display only | Add, list and remove the shared AI accounts | + Add AI account; Remove | The choice per user is on `#/users/:id` |
| `#/maintenance` | Maintenance | `ui/maintenance.js` | `renderMaintenance` | `api-admin.ts` | admin display only | Clean old run workspaces | Clean up | The clean action is a native confirm (`maintenance.js:12`) |
| `#/watchers` | Watchers | `ui/watchers.js`, `ui/watcher-form.js` | `renderWatchers` | `api-admin.ts`, `api-repos.ts`, `api-flows.ts` | admin display only | Scan watchers by repository; add a watcher | Add a watcher | Compact tables, no row buttons; the repository group heading links to `#/repos/:id` |
| `#/watchers/:id` | — | `ui/watchers.js`, `ui/watcher-form.js` | `renderWatcherDetail` | `api-admin.ts`, `api-monitor.ts`, `api-repos.ts`, `api-flows.ts` | admin display only | Check, edit, enable or disable, delete a watcher; switch the monitor's bug stories | Check now | Delete sits in a Danger group |
| `#/settings` | Settings | `ui/admin.js` | `renderSettings` | `api-admin.ts` | admin display only | Change server settings | Save | Shares a file with Watchers (F6) |
| `#/operations` | Overview | `ui/operations.js` | `renderOperations` | `health.ts`, `api-admin.ts`, `api-runs.ts`, `api-repos.ts`, `api-audit.ts` | admin display only | See what needs attention | Cancel run (Health card) | — |
| `#/problems` | Problems | `ui/problems.js`, `ui/monitor.js` | `renderProblems` | `api-monitor.ts`, `api-admin.ts` (config) | admin display only | See what the monitor found; mute or retry | Retry / Mute | Same monitor confirm text as `admin.js:41` (`problems.js:88`) |
| `#/trends` | Trends | `ui/trends.js`, `ui/controller-suggestions.js` | `renderTrends` | `api-monitor.ts`, `api-setting-backups.ts` | admin display only | See what waits for you (suggestions, problems), the outcome of setting changes and the step trends | Approve / Dismiss | No buttons in read-only view |
| `#/problems/:id` | — | `ui/problems.js`, `ui/monitor.js` | `renderProblemDetail` | `api-monitor.ts` | admin display only | See one finding with evidence, bug stories and runs; make a story, retry or mute it | Make a story now | Buttons in a Bug story group and a Mute group |
| `#/models` | Models | `ui/models.js` | `renderModels` | `api-admin.ts` (config, providers) | admin display only | Choose which model runs which step; test a model | Save | 3 tables, none inside `.table-box` |
| `#/models/:name` | — | `ui/models.js` | `renderModelDetail` | `api-admin.ts` (config, providers) | admin display only | See, test, change or remove one provider | Save provider, Remove provider | Remove asks first; built-in providers are saved as an override |
| `#/dashboard` | Dashboard | `ui/dashboard.js` | `renderDashboard` | `api-admin.ts` (stats, evals), `clarity.ts`, `api-runs.ts` | admin display only | See the last 30 days of runs, cost and failing steps | Read (no action) | Run status again (F1); 7 tables, none inside `.table-box` |
| `#/users` | Users | `ui/users.js` | `renderUsers` | `api-users.ts`, `view-as.ts` | admin display only | Add, block and limit users; preview a user | Add user | One modal call site serves 11 dialogs (`users.js:113`) |
| `#/users/:id` | — | `ui/user-detail.js` | `renderUserDetail` | `api-users.ts`, `view-as.ts` | admin display only | See one account and use its actions | Edit / Limits / App repositories / New link / View as user; Reset password / Unlock / Block; Delete | Same dialogs as the list had (`DIALOGS` in `ui/users.js`) |
| `#/audit` | Audit | `ui/audit.js` | `renderAudit` | `api-audit.ts`, `api-users.ts` (filter) | admin display only | Find who did what; export | Filter / Export / Details | Table without `.table-box` (`audit.js:79`); a line opens a detail row |
| `#/access-report` | Access report | `ui/access-report.js` | `renderAccessReport` | `api-access-report.ts` | admin display only | See who has which right and where it comes from; export | Export CSV / Export JSON | Read-only |
| `#/autonomy` | Autonomy | `ui/autonomy.js` | `renderAutonomy` | `api-autonomy.ts`, `api-audit.ts` (history) | admin display only | See the level, gate and history of each repository and flow; promote, approve, demote | Promote / Approve / Demote | Checks and history are `cards` tables in named regions; read-only at 767 px and below |

## User display

The page at `/user/`. 8 route rows. `USER_HASH` allows exactly these (`ui/auth.js:223`); any other hash is replaced by `#/runs` (`userHash`, `ui/auth.js:232`).

| Route | Nav label | UI module | Renderer | API handlers | Audience | Primary task | Primary action | Pain points |
|---|---|---|---|---|---|---|---|---|
| `/user/#/home` | Home | `ui/home.js` | `renderHome` | `api-runs.ts` | user; admin read-only preview | See what needs me, what is running and what finished | Follow the best next action (head button) | Polls every 30 s; groups come from each run's next-step record |
| `/user/#/start` | Start work | `ui/user/start.js` | `renderStart` | `api-flows.ts`, `api-repos.ts`, `api-runs.ts` | user; admin read-only preview | Start a run | Start | Needs a published flow and a GitHub repository (`NO_FLOWS`, `NO_REPOS`) |
| `/user/#/setup` | Setup check | `ui/setup-check.js` | `renderSetupCheck` | `api-admin.ts` (`setup-check`) | admin; a user gets a plain card | See whether git, Claude Code, Codex and their sign-ins are ready | Check again | No input fields |
| `/user/#/start-guide` | Get started | `ui/onboarding-guide.js` | `renderOnboardingGuide` | `api-onboarding.ts` (`progress`), `api-admin.ts` (`setup-check`) | user display; an admin runs the checks, others get a note | Go through the first steps, one at a time | Continue / Back | No input fields |
| `/user/#/help` | Help | `ui/simple.js` | `renderSimpleHelp` | `api-auth.ts` (`me/view`) | user display, Simple and Advanced | Read what the Foundry's words mean and who to ask | none | No input fields |
| `/user/#/change/:id` | — | `ui/simple-change.js` | `renderSimpleChange` | `api-changes.ts` | user display, Simple and Advanced; a preview goes to the project page | Ask for a change in words: questions, cards, Yes, build this / Not now | Send / Send my answers / Change / Yes, build this / Not now / Try again | Text boxes: the request, a free answer per question, a card's title and points |
| `/user/#/agents` | Claude and Codex | `ui/onboarding-agents.js` | `renderOnboardingAgents` | `api-onboarding.ts`, `api-admin.ts` (`setup-check`) | admin; a user gets a plain card | Answer questions about Claude Code and Codex | Pick an answer / Change | No input fields |
| `/user/#/runs` | My runs | `ui/user/runs.js` | `renderMyRuns` | `api-runs.ts` | user; admin read-only preview | Find a run and its next step | Open a run (card link) | Polls every 30 s; Remove asks with `confirmDialog` |
| `/user/#/runs/:id` | — | `ui/user/runs.js` | `renderMyRun` | `api-runs.ts` (incl. event stream) | user; admin read-only preview | Follow one run, answer, approve, cancel | Send answer / Approve / Cancel | A second detail page for the same run (F3) |
| `/user/#/repos` | My repositories | `ui/repos.js` | `renderRepos` with `admin: false` | `api-repos.ts` | user; admin read-only preview | Add and manage own repositories | Add repository | Same module as the admin page; a row has the next step and Open |
| `/user/#/repos/:id` | — | `ui/repo-view.js` | `renderRepo` with `admin: false` | `api-repos.ts` | user; admin read-only preview | See one own repository: overview, connection, dangerous actions | Test connection / Change authentication; Generate a new key / Remove | Same module as the admin page; read-only preview shows no buttons |
| `/user/#/epics` | Epics | `ui/epics.js` | `renderEpics` | `api-epics.ts` | user; admin read-only preview | See how far each epic is | Pick a repository | Shared with the admin display |
| `/user/#/epics/:id` | — | `ui/epic-page.js` | `renderEpic` with `admin: false` | `api-epics.ts` | user; admin read-only preview | See one epic | Refresh | Same module as the admin page |
| `/user/#/campaigns` | Campaigns | `ui/campaigns.js` | `renderCampaigns` | `api-campaigns.ts` | user; admin read-only preview | See your campaigns and make a new one | Create campaign | Same module as the admin page |
| `/user/#/campaigns/:id` | — | `ui/campaigns.js` | `renderCampaign` with `admin: false` | `api-campaigns.ts` | user; admin read-only preview | See one campaign | Approve | Same module as the admin page |
| `/user/#/refinement` | Refinement | `ui/refinement.js` | `renderRefinement` (list) | `api-refinement.ts` | user; admin read-only preview | Find or start a session | New session | Shared with the admin display |
| `/user/#/refinement/:id` | — | `ui/refinement.js` and six `refinement-*.js` | `renderRefinement` (session) | `api-refinement.ts`, `api-refinement-publish.ts` | user; admin read-only preview | Refine an idea | Ask the architect | Longest page, see `#/refinement/:id` above |

Admin preview: `/user/?as=<id>` (`ui/view-as.js`) draws these pages for the chosen user with the buttons that change things hidden (`readOnly`).

## Special addresses

| Address | Display | What happens |
|---|---|---|
| `/` (no hash) | admin | With something waiting, `startHash` sets `#/your-turn` (`ui/turn.js:14`, `ui/app.js:452`); with nothing waiting `route()` draws `#/flows` (`app.js:379`). The address bar stays empty in that case. `#` and `#/` are not "no hash" here: they draw `welcome()` |
| `/` (unknown hash) | admin | Any section not in `route()` falls to the last `else`: `welcome()` (`app.js:422`); the hash is not changed |
| `/user/` (no hash) | user | Always `#/home` (`ui/user/app.js`); Home shows its own empty state with a Start work button. `#` and `#/` count as no hash (`isNoHash`, `ui/auth.js:226`) |
| `/user/` (unknown hash) | user | `userPage` replaces the address by `#/runs` (`ui/user/app.js:30`) |
| `#/set-password/:token` | both | A hash route (`linkToken`, `ui/auth.js:12`). The router reloads the page; the sign-in page then shows "Choose your password" (`auth.js:155`) |
| `/user/?as=<id>` | user | Admin only. Read-only preview of that user (`ui/view-as.js:86`). A user ignores `as`. An admin without `as` is sent to `/` |
| Wrong display | both | A user opening `/` goes to `/user/` and an admin opening `/user/` without `as` goes to `/`; a valid user hash is kept in both directions (`otherDisplay`, `ui/auth.js:241`) |
| Preview ended | user | The server ended the view: `beginView` calls `viewEndedCard`, which draws a card with "View again" and "Back to the admin display"; nothing else is drawn (`view-as.js:60-75`, `ui/user/app.js:66`) |

## Screens without a route

| Screen | File | States read from the code |
|---|---|---|
| Sign-in page | `ui/auth.js:155` | Sign in; error line; the top nav is hidden while signed out (`style.css:80`) |
| First setup | `ui/auth.js:155` | "Create the admin account": name, e-mail, password |
| Change-password dialog | `ui/auth.js:76` | Modal: current password, new password |
| Health bar | `ui/health.js` | Hidden until loaded; ok, bad, or "server does not answer"; every page change and every 30 s (`health.js:51-55`); Cancel run button with a native confirm (`health.js:44`) |
| "Since you last looked" strip | `ui/since.js`, started at `ui/app.js:455` | Hidden until there is something; checks every 30 s while the tab is visible (`since.js:134`); can be dismissed |
| Sidebar flow list | `renderSidebar`, `ui/app.js:73` | Draft and Blank buttons plus one link per flow, drawn on every admin page; under 760 px it stacks above `main` |
| Turn badge and tab title | `ui/turn.js:17` | Count on the Your turn link and in the title |
| Toast | `ui/dom.js` | One line at the bottom, error or info |
| Route error | `ui/app.js:425`, `ui/user/app.js:50` | `div.errors` with the error message, in both routers |

## States

Loading, empty, error and live update per route, from the code. "Errors" means the router's `errors` box unless another is named. A loading marker is drawn at once on `#/runs` (`runs.js:63`), `#/board` (`board.js:155`), `#/library` (`library.js:117`), `#/dashboard` (`dashboard.js:124`), `#/models` (`models.js:172`) `#/operations` (`operations.js`) and `/user/#/runs/:id` (`user/runs.js:340`); `#/audit` shows one when it reloads (`audit.js`). Since part 8 all six Administration pages (`#/users`, `#/watchers`, `#/problems`, `#/dashboard`, `#/audit`, `#/settings`) draw a skeleton (`loadingState`) at once and an `errorState` with Retry on failure; a failed reload of Users, Watchers or Problems keeps the list and shows a `staleNote`; a failed part of the Dashboard is a `partNote` on its section, and a failed monitor call on Watchers is an `errorState` in the monitor card. Save on Settings shows "Saving…", "Saved at …" or "Not saved." next to the button. All other routes leave `main` as it was until the first `await` ends.

| Route | Empty | Errors | Live update |
|---|---|---|---|
| `#/home` | `data.empty` text from the server (`turn.js`), or `EMPTY` when nothing exists | errors box | poll 5 s (Your turn) and 30 s (runs, queue, health) |
| `#/epics` | `emptyState` | `errorState` with Retry | none (Refresh button) |
| `#/epics/:id` | `emptyState` (no data, no stories, no repository named) | `errorState` with Retry; stale note on a failed refresh | cleanup returned |
| `#/product-faults` | `emptyState` (no faults); the page of one fault shows `errorState` for an unknown fault | `errorState` with Retry | cleanup returned |
| `#/campaigns` | `emptyState` | `errorState` with Retry; form errors as `errorState` above the form | none (Refresh button) |
| `#/campaigns/:id` | "No repositories to show." | `permissionState` on 403 or 404; `errorState` with Retry; stale note on a failed refresh | cleanup returned |
| `#/board` | `data.empty` (`board.js:77`) | errors box | poll 5 s |
| `#/board/:id` | `data.empty` | errors box | poll 5 s |
| `#/refinement` | "No refinement sessions yet..." (`refinement.js:472`) | errors box | none found |
| `#/refinement/:id` | per section: `NO_BRIEF`, `NO_MAP`, "No view yet." | errors box | none found |
| `#/flows` | welcome page is the empty state | errors box | none |
| `#/flows/:name` | "No steps yet" in the graph (`graph.js:37`) | errors box; validation errors in `ui.errors` | none |
| `#/new` | blank editor | errors box | none |
| `#/library` | none found | errors box | none |
| `#/start` | `NO_FLOWS_ADMIN` with a flow-editor link, `NO_REPOS` (`user/start.js`, #436) | skeleton, then `errorState` with Retry, `permissionState` on 403; a failing repository list only in step 2; a failed Start is an alert under the form | none |
| `#/change/:id` | the empty text box when no request is open | a plain sentence with Try again (first load); a failed action keeps the typed text | reads again every 5 s while the Foundry is thinking |
| `#/runs` | "No runs yet. Open a flow and press ▶ Run." (`runs.js:90`) | errors box | poll 30 s (`runs.js:93`) |
| `#/runs/:id` | "No steps" in the graph | skeleton, `NOT_FOUND`, `permissionState` or `errorState` with Retry on first load; stream loss gives a banner with Reconnect; transcript and diff failures give an inline `errorState` with Retry | event stream |
| `#/repos` | "No repositories yet..." (`repos.js:395`) | errors box | none |
| `#/repos/:id` | `NO_REPO` with a link back (`repo-view.js`) | skeleton, then `errorState` with Retry, `permissionState` on 403; stale note on a failed reload | cleanup returned |
| `#/all-repos` | "No repositories yet." (`ALL_SCOPE.empty` in `admin-repos.js`) | errors box | cleanup returned |
| `#/credentials` | "No stored credentials yet." (`admin-credentials.js:36`) | errors box | cleanup returned |
| `#/ai-accounts` | "No AI accounts yet." (`admin-ai-accounts.js`) | errors box | cleanup returned |
| `#/maintenance` | no empty state | toast | none |
| `#/watchers` | `div.empty` (`watchers.js`) | errors box | none found |
| `#/watchers/:id` | `errorState` for an unknown id, with a link back | skeleton; errors box on first load | none found |
| `#/settings` | no empty state | errors box | none |
| `#/operations` | per card: "Nothing is waiting.", "No entries.", "No account is at a limit." | "Not available" in the cards and tiles that depend on the failed call | none; open it again |
| `#/problems` | none found | `h1` plus `status bad` line (`problems.js:214`) | none |
| `#/trends` | a plain sentence in each section | skeleton, then `errorState` with Retry | none |
| `#/problems/:id` | `errorState` for an unknown id, with a link back | skeleton, then `errorState` with Retry | none |
| `#/models` | none found | errors box | none |
| `#/models/:name` | "This provider is not set up." | `errorState` with Retry | none |
| `#/dashboard` | per table `list.length ?` | errors box | none |
| `#/users` | none found | errors box | none |
| `#/users/:id` | "This account does not exist." with a link to Users | skeleton, then errors box; a failed reload keeps the page and shows a `staleNote` | none |
| `#/audit` | "No entries." (`audit.js:122`) | errors box | none |
| `#/access-report` | `emptyState` (`access-report.js`) | `loadingState`, then `errorState` | cleanup returned |
| `#/autonomy` | "No repositories." / "No flows." | skeleton, then a note with Retry; a failed history keeps the levels | none |
| `/user/#/home` | `EMPTY` with Start work and My repositories (`home.js`), `ALL_CLEAR` | errors box | poll 30 s |
| `/user/#/start` | `NO_FLOWS` and `NO_REPOS` (`user/start.js`, #436) | same as `#/start` | none |
| `#/setup` | none (a plain card for a user or a preview) | skeleton, then `errorState` with Retry | none (Check again buttons) |
| `/user/#/setup` | none (a plain card for a user) | same as `#/setup` | none |
| `#/help` | none | the page draws without the contact line when it cannot be read | none |
| `#/agents` | none (a plain card for a user or a preview) | skeleton, then `errorState` with Retry | none (the buttons start each call) |
| `/user/#/agents` | none (a plain card for a user) | same as `#/agents` | none |
| `/user/#/start-guide` | none (Welcome is the first step) | skeleton, then `errorState` with Retry | none (the buttons save the step) |
| `/user/#/help` | none | the page draws without the contact line when it cannot be read | none |
| `/user/#/change/:id` | the empty text box when no request is open | a plain sentence with Try again (first load); a failed action shows a plain note and keeps the typed text | reads again every 5 s while the Foundry is thinking |
| `/user/#/runs` | `NO_RUNS` plus a Start work link (`user/runs.js:145`) | errors box | poll 30 s |
| `/user/#/runs/:id` | `NOT_FOUND` with a link back, `NO_STEPS`, `NO_CHANGES` | skeleton, `permissionState` or `errorState` with Retry on first load; stream loss gives a banner with Reconnect; a diff failure gives an inline `errorState` with Retry | stream and poll 30 s |
| `/user/#/repos` | "No repositories yet..." | errors box | none |
| `/user/#/repos/:id` | `NO_REPO` with a link back | same as the admin page | cleanup returned |
| `/user/#/epics` | as admin | as admin | none (Refresh button) |
| `/user/#/epics/:id` | as admin | as admin | cleanup returned |
| `/user/#/campaigns` | as admin | as admin | none (Refresh button) |
| `/user/#/campaigns/:id` | as admin | as admin | cleanup returned |
| `/user/#/refinement` | as admin | errors box | none found |
| `/user/#/refinement/:id` | as admin | errors box | none found |

## Responsive layout

From code, not measured. `ui/style.css` has two width rules. R1 is `max-width: 1100px` (line 288): `.editor`, `.run-grid` and `.dash-grid` become one column and `.graph-pane` stops sticking. R2 is `max-width: 760px` (lines 292 and 381): short brand, `.layout` one column (sidebar above main), main padding 16 px, `.repo` hidden, `.top` scrolls sideways, `.route` two columns; on the user display the top bar is no longer sticky. The checks at 768 and 390 are guesses to confirm with the overflow measure in `measurement.md`. `.table-box { overflow-x: auto }` (line 368) is used only by `runs.js:72`, `repos.js:392`, `refinement.js:469`.

| Route | At 768 (R1 only) | At 390 (R1 and R2) |
|---|---|---|
| `#/home` | Cards; 17-link nav is wider than 768 and has no wrap or scroll above 760 | Nav scrolls sideways; sidebar stacks above |
| `#/epics` | `.table-box` scrolls | Rows are cards |
| `#/epics/:id` | Chain graph and tables scroll in their own boxes | Same |
| `#/product-faults` | `.table-box` scrolls | Same |
| `#/campaigns` | `.table-box` scrolls | Rows are cards |
| `#/campaigns/:id` | `.table-box` scrolls | Rows are cards |
| `#/board` | Board columns probably wider than main | Probably clipped; no rule |
| `#/board/:id` | As `#/board` | As `#/board` |
| `#/refinement` | Table in `.table-box` scrolls | Same |
| `#/refinement/:id` | Single column from the shared styles; long text | Probably long; no rule |
| `#/flows` | Welcome page fits | Sidebar (all flows) takes the first screen |
| `#/flows/:name` | `.editor` and graph in one column (R1) | Same plus a stacked sidebar |
| `#/new` | As `#/flows/:name` | As `#/flows/:name` |
| `#/library` | Cards | Probably fits |
| `#/start` | Form, max 640 px | Fits |
| `#/change/:id` | One column of text | Fits |
| `#/setup` | Cards, max 640 px | Fits |
| `#/help` | One column of text | Fits |
| `#/agents` | Cards, max 640 px | Fits |
| `#/runs` | `.table-box` scrolls | Same |
| `#/runs/:id` | `.run-grid` one column (R1) | Step graph above the log; long page |
| `#/repos` | `.table-box` scrolls | Same |
| `#/repos/:id` | Cards; fits | Same |
| `#/all-repos` | Table not in `.table-box`: probably overflows | Probably overflows |
| `#/credentials` | Table not in `.table-box` | Probably overflows |
| `#/ai-accounts` | `.table-box` scrolls | Same |
| `#/maintenance` | Form | Probably fits |
| `#/watchers` | Compact tables | Probably fits |
| `#/watchers/:id` | Single column | Probably fits |
| `#/settings` | Form | Probably fits |
| `#/operations` | `.dash-grid` one column (R1); 2 compact tables | Probably overflows |
| `#/problems` | Compact tables not in `.table-box` | Probably overflows |
| `#/trends` | Compact tables | Probably fits |
| `#/problems/:id` | Single column | Probably fits |
| `#/models` | 3 tables not in `.table-box` | Probably overflows |
| `#/models/:name` | Cards in one column | Same |
| `#/dashboard` | `.dash-grid` one column (R1); 7 tables | Probably overflows |
| `#/users` | Shared table in a scroll box | Same |
| `#/users/:id` | Cards in one column | Fits |
| `#/audit` | Table not in `.table-box` | Probably overflows |
| `#/access-report` | Tables | Read-only |
| `#/autonomy` | `cards` tables in named regions | Read-only; fits |
| `/user/#/home` | Rows wrap (`.home-row`) | Fits |
| `/user/#/start` | Top bar wraps (`style.css:372`) | Fits |
| `/user/#/setup` | Cards, max 640 px | Fits |
| `/user/#/agents` | Cards, max 640 px | Fits |
| `/user/#/start-guide` | One column, one step at a time | Fits |
| `/user/#/help` | One column of text | Fits |
| `/user/#/change/:id` | One column, big buttons | Fits |
| `/user/#/runs` | Cards | Fits |
| `/user/#/runs/:id` | `.run-grid` one column | Long page |
| `/user/#/repos` | `.table-box` scrolls | Same |
| `/user/#/repos/:id` | Cards; fits | Same |
| `/user/#/epics` | As admin | As admin |
| `/user/#/epics/:id` | As admin | As admin |
| `/user/#/campaigns` | As admin | As admin |
| `/user/#/campaigns/:id` | As admin | As admin |
| `/user/#/refinement` | `.table-box` scrolls | Same |
| `/user/#/refinement/:id` | As admin | As admin |

## Inline styles

Count of `style:` occurrences per file (one line can hold more than one). Repeat with:

```
grep -o 'style *:' ui/*.js ui/user/*.js | sort | uniq -c
```

Total 1 in 1 files. Lines that contain one: 1.

| File | Uses |
|---|---|
| `ui/dashboard.js` | 1 |

Three lines stay inline for good, all in `ui/dashboard.js`: `tip.style.left` and `tip.style.top` (the chart tip position, computed from the bar) and the `rate-fill` width (computed from the data). Only the last is a `style:` use, so the grep counts 1 for `ui/dashboard.js`. The runs, repositories and refinement pages and the editor files are clean.
