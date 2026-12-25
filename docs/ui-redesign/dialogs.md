# Dialogs

Read from the code at commit `27479e3`. Part of the audit in `README.md`; the routes are in `inventory.md`.

Four mechanisms draw a dialog:

- **`modal(title, build, { busy })`** in `ui/dom.js:161`: the base. It draws a title, a close button (✕) and whatever `build(close)` returns. Called at 25 sites in 18 files. A dialog that lost `#modal-root` removes its listener and leaves the newer content; its promise then says "closed", not "finished".
- **Wrappers over `modal`:** `callDialog` (`ui/users.js:113`, 11 callers), `confirmDialog` in `ui/dom.js` (the shared yes/no dialog, used by `ui/flow-page.js`, `ui/library.js`, the refinement pages and `adminRunActions`), `confirmDialog` in `ui/user/runs.js` (`:76`; a separate helper of the same name), `decisionDialog` in `ui/run-dialogs.js` (`:12`, re-exported by `ui/user/runs.js`), `withDialog` (`ui/user/runs.js:374`, guards against a second dialog), `openDetail` (`ui/turn-act.js:12`, loads the detail first).
- **A dialog of its own:** the command palette in `ui/palette.js` (combobox and listbox, drawn in `#modal-root` next to any open dialog). The audit test requires a row for every file that builds its own `role="dialog"`.
- **Native `confirm` and `prompt`:** 0 calls (the second table is empty).

The call-site count is only where to start. One site can serve several dialogs; each variant a person can see has its own row. A row is keyed by file and dialog name; the test checks that the rows are unique and that no call site is left out. It cannot see a new variant added inside a call site other than `callDialog`.

## Dialogs

| File | Dialog | Opened by | Fields | Primary action | Helper |
|---|---|---|---|---|---|
| `ui/views.js` | Save view | Save view in the filter bar of Runs, Board, Refinement and My runs | name (1–40 characters) | Save | `modal` |
| `ui/views.js` | Manage views | Manage views in the row of saved views | new name (rename), none (move, delete with an inline confirmation) | Done | `modal` |
| `ui/admin-repos.js` | Repository settings | Edit in Branches or Run settings on `#/repos/:id` (`ui/repo-admin-sections.js`); Branches shows the branch fields, Run settings the test command and docs | main branch, develop branch, protected branches / test command, docs | Save | `modal` |
| `ui/admin-repos.js` | Definition of Ready | Edit Definition of Ready in Run settings on `#/repos/:id` | checklist items | Save | `modal` |
| `ui/admin-repos.js` | Review rules | Edit review rules in Review rules on `#/repos/:id` (`ui/repo-admin-sections.js`) | review rules | Save | `modal` |
| `ui/admin-repos.js` | Transfer repository | Transfer in Dangerous actions on `#/repos/:id` | new owner e-mail | Transfer | `modal` |
| `ui/watcher-form.js` | Add a watcher / Edit a watcher | + Add watcher or Edit in Watchers on `#/repos/:id` (this repository only) | as the dialog on `#/watchers` | Save watcher | `modal` (`repoWatcherDialog`) |
| `ui/repo-admin-sections.js` | Delete watcher | Delete on a watcher in Watchers on `#/repos/:id` | none | Delete watcher | `confirmDialog` |
| `ui/admin.js` | Delete watcher | Delete button on a watcher card of `#/watchers` (repository, monitor and not-connected paths) | none | Delete watcher | `confirmDialog` |
| `ui/operations.js` | Cancel this run | Cancel run in the Health card of the Overview | none | Cancel the run | `confirmDialog` (`ui/health.js`) |
| `ui/maintenance.js` | Remove workspaces | Clean up button on `#/maintenance` | none | Clean up | `confirmDialog` |
| `ui/monitor.js` | Switch on with a fresh state file | Switch on button when the state file cannot be read (`#/watchers` and `#/problems`, through `confirmUnreadable`) | none | Switch on | `confirmDialog` |
| `ui/flow-page.js` | Run <flow> | Test run button in the flow editor | task, repository, one input per flow variable | Run (also Cmd+Enter); with an empty task the first click only warns and the button becomes "Run without a task" (inline, no second dialog) | `modal` |
| `ui/flow-page.js` | Draft a flow with Claude | Sidebar button, `welcome()` button | request text | Draft | `modal` (`generateDialog(false)`) |
| `ui/flow-page.js` | Ask Claude to change this flow | More menu in the flow editor | request text | Apply | `modal` (`generateDialog(true)`) |
| `ui/flow-page.js` | Discard unsaved changes | Open another flow, Blank flow or Draft a flow with an edited flow | none | Discard | `confirmDialog` |
| `ui/flow-page.js` | Overwrite flow | Save under the name of another flow | none | Overwrite | `confirmDialog` |
| `ui/flow-page.js` | Delete flow | Delete in the More menu of the flow editor | none | Delete | `confirmDialog` |
| `ui/auth.js` | Change password | Change password button in the header | current password, new password | Change password | `modal` |
| `ui/metrics-sharing.js` | Account settings | Account settings button in the header | switch "Share the metrics of my runs" | (saved when switched) | `modal` |
| `ui/metrics-shared.js` | What is shared | What is shared link on the Today item and in Account settings | none | (read only) | `modal` |
| `ui/health.js` | Cancel this run | Cancel run on a problem of the health line | none | Cancel the run | `confirmDialog` (`ui/dom.js`) |
| `ui/kit/overlays.js` | Dialog and drawer of the kit | Callers of `dialog()` and `drawer()` (none in a page yet) | whatever `build(close)` returns | set by the caller | kit layer |
| `ui/work-panel.js` | Story panel | A card on the board, on a narrow screen (a side panel, not a dialog, on a wide one) | none | Back, Close | own dialog |
| `ui/palette.js` | Search | Search button, Ctrl/⌘+K, `/` | search text; Single-key shortcuts checkbox | Enter opens the active result | own dialog |
| `ui/ask-view.js` | Ask Foundry | Ask Foundry button in the top bar of both displays, only while Ask Foundry is switched on | question (1–4000 characters); Send the page I am on with my question (checkbox) | Send (also Ctrl/⌘+Enter) | own dialog (a drawer at the right side, built in `ui/ask-view.js`, run by `ui/ask.js`) |
| `ui/ask-view.js` | Review the change | Review the change on an action card in the Ask Foundry drawer | none; six rows of the server's preview (action, now, what changes, impact, undo, who may do this) | Confirm the change (danger button when the impact is high); Cancel, ✕, the backdrop and Escape cancel | `modal` (`reviewDialog`) |
| `ui/ask-view.js` | Pick a step | Review the change on the action card "Resume the run from a step" (admins only) | step (a list of the steps the run has done) | Show the change (does nothing until a step is picked); Cancel, ✕, the backdrop and Escape cancel | `modal` (`stepDialog`) |
| `ui/ask-view.js` | Write a hint | Review the change on the action card "Retry the change with a hint" | hint (a text, at most 60,000 characters) | Show the change (does nothing until a text is written); Cancel, ✕, the backdrop and Escape cancel | `modal` (`textDialog`) |
| `ui/ask.js` | Delete this conversation? | Delete under a conversation in the Ask Foundry drawer | none | Delete | `confirmDialog` |
| `ui/prefs.js` | Appearance | Appearance button in the header | theme (System, Light, Dark), density (Comfortable, Compact) | none; a click applies at once, the ✕ closes it | `modal` |
| `ui/library.js` | Insert from library | Insert from library button in the flow editor (`flow-page.js`, `onLibrary`) | search; category; one card per block with its scope. Then a preview: steps, variables added, renamed ids | **Insert** in the preview (closes with that block); **Back** returns to the list. An invalid block cannot be picked | `modal` |
| `ui/library.js` | Save step as block | Button on a step | id, name, category, description, scope | Save | `modal` |
| `ui/library.js` | Overwrite block | Save a step as a block under an id that exists | none | Overwrite | `confirmDialog` |
| `ui/library.js` | Delete block | Delete on a block of the Library page | none | Delete | `confirmDialog` |
| `ui/monitor.js` | This is not a problem | Button on a finding | reason | Mute | `modal` |
| `ui/monitor.js` | Mute a finding | Button on a finding | reason, duration | Mute | `modal` |
| `ui/monitor.js` | Mute a detector | Button on a detector | detector (when picked here), reason, duration | Mute | `modal` |
| `ui/refinement-draft.js` | Remove draft | Remove draft on a story draft | none | Remove draft | `confirmDialog` (`ui/dom.js`) |
| `ui/refinement-draft.js` | Move to notes | Move to notes on a remark | none | Move | `confirmDialog` (`ui/dom.js`) |
| `ui/refinement-parts.js` | Merge drafts | Merge on a story draft | none | Merge | `confirmDialog` (`ui/dom.js`) |
| `ui/refinement-publish.js` | Publish anyway | Publish while some text has no place on the page | none | Publish anyway | `confirmDialog` (`ui/dom.js`) |
| `ui/refinement-ready.js` | Remove reason | Remove reason on an accepted item | none | Remove reason | `confirmDialog` (`ui/dom.js`) |
| `ui/refinement-suggest.js` | Replace text | Accept on a suggestion for a field that has text | none | Replace | `confirmDialog` (`ui/dom.js`) |
| `ui/refinement-talk.js` | Remove entry | Remove on a map entry | none | Remove | `confirmDialog` (`ui/dom.js`) |
| `ui/refinement.js` | Drop this session | Drop on the session page | none | Drop | `confirmDialog` (`ui/dom.js`) |
| `ui/refinement-publish.js` | Publish to GitHub | Publish on the session page | per ready draft: labels, "Start building this story" | Create the issues | `modal` |
| `ui/refinement-ready.js` | Accept anyway | Button on a failed ready check | reason (required) | Accept | `modal` |
| `ui/refinement-suggest.js` | Edit and accept | Button on a suggestion | edited text | Accept | `modal` |
| `ui/refinement-suggest.js` | Reject suggestion | Button on a suggestion | reason (optional) | Reject | `modal` |
| `ui/refinement-talk.js` | Edit entry | Edit on a map entry | text | Save | `modal` |
| `ui/refinement-new.js` | New refinement session | New session and Refine an existing issue on `#/refinement`; Refine an idea first and Refine an existing issue on `#/start` | repository, kind (an idea or an existing issue), then title (optional) and idea, or issue number; with no repository it shows a link to `#/repos` | Start session | `modal` |
| `ui/refinement.js` | Rename session | Rename on the session page | title | Save | `modal` |
| `ui/repo-connect.js` | Add repository | Add repository on `#/repos` | step 1 address; step 2 method and 3 details (method list from `methodsFor`, fields change with the method); then the read-back of the automatic connection test | Next / Back / Add repository / Done (also Change details, Test again) | `modal` (`repoDialog`) |
| `ui/repo-connect.js` | Change authentication | Next step on a row, or Connection on `#/repos/:id` | method; fields change with the method; a confirm step with a checkbox before every change | Continue / Back / Replace the sign-in / Done | `modal` (`repoDialog` with `repo`) |
| `ui/repo-move.js` | Move to GitHub | Move to GitHub on an own local row of `#/repos` | target (one of my GitHub repositories, or a new name), Private, Also move closed stories | Check / Move / Cancel (Close after a move) | `modal` (`moveDialog`) |
| `ui/repos.js` | Definition of Ready | Overview on `#/repos/:id` | none (read-only list) | none; the ✕ closes it | `modal` |
| `ui/repos.js` | Remove repository | Dangerous actions on `#/repos/:id` | none | Remove | `confirmDialog` (`ui/dom.js`) |
| `ui/repos.js` | Generate a new key | Dangerous actions on `#/repos/:id` (deploy key only) | none | Generate a new key | `confirmDialog` (`ui/dom.js`) |
| `ui/turn-act.js` | Show questions | Button on a Your turn item with questions | answer per question; Accept all recommendations; Use recommendation | Post answers | `openDetail` |
| `ui/turn-act.js` | Show plan | Button on an item that waits for plan approval | notes | Approve or Reject | `openDetail` |
| `ui/turn-act.js` | Show split | Button on an item that waits for split approval | notes | Approve or Reject | `openDetail` |
| `ui/turn-act.js` | Show request | Button on an approval item | notes | Approve or Reject | `openDetail` |
| `ui/turn-act.js` | Retry with a hint | Button on a failed item | hint | Retry | `openDetail` |
| `ui/autonomy.js` | Promote <component> | Promote on `#/autonomy` | reason | Ask for approval | `changeDialog` (`ui/autonomy.js`) |
| `ui/autonomy.js` | Demote <component> | Demote on `#/autonomy` | new level, reason | Demote | `changeDialog` (`ui/autonomy.js`) |
| `ui/run-dialogs.js` | Cancel this run? | Cancel on `#/runs/:id` | none | Cancel the run | `confirmDialog` (`ui/dom.js`) |
| `ui/run-dialogs.js` | Re-run from this step? | "Retry from step…" on `#/runs/:id` | none | Re-run | `confirmDialog` (`ui/dom.js`) |
| `ui/run-dialogs.js` | Approve | Approve on `#/runs/:id` | note (optional) | Approve | `decisionDialog` |
| `ui/run-dialogs.js` | Reject | Reject on `#/runs/:id` | reason (optional) | Reject | `decisionDialog` |
| `ui/user/runs.js` | Remove this run | Remove on a queued card of `/user/#/runs` | none | Remove the run | `confirmDialog` |
| `ui/user/runs.js` | Cancel this run | Cancel on `/user/#/runs/:id` | none | Cancel the run | `confirmDialog` through `withDialog` |
| `ui/user/runs.js` | Approve | Approve on `/user/#/runs/:id` | note (optional) | Approve | `decisionDialog` (`ui/run-dialogs.js`) through `withDialog` |
| `ui/user/runs.js` | Reject | Reject on `/user/#/runs/:id` | reason (optional) | Reject | `decisionDialog` (`ui/run-dialogs.js`) through `withDialog` |
| `ui/service-accounts.js` | Add service account | Add service account or Edit scope in the Service accounts section of `#/users` | name, the routes the account may call (checkboxes) | Add / Save | `modal` |
| `ui/service-accounts.js` | Service token | after Add service account or Rotate in the Service accounts section of `#/users` | the token (read-only, shown once) | Done | `modal` |
| `ui/admin-ai-accounts.js` | Add an AI account | + Add AI account on `#/ai-accounts` | name, kind, secret (password) | Add | `modal` |
| `ui/user-ai-account.js` | AI accounts of a user | Change AI accounts on `#/users/:id` | Claude steps, Codex steps | Save | `modal` |
| `ui/mail-notify.js` | E-mail notifications | the E-mail notifications button in the account menu | needs me, finished | none (a switch saves at once) | `modal` |
| `ui/second-factor.js` | Second factor | the Second factor button in the account menu | code (turn on, turn off) | Turn on, Make new recovery codes, Turn off | `modal` |
| `ui/users.js` | Add user | Add user on `#/users` | the user form (`userForm`) | Add user | `callDialog` (`addDialog`) |
| `ui/users.js` | New link | Action on `#/users/:id` | none | New link | `callDialog` (`linkDialog`) |
| `ui/users.js` | Reset password | Action on `#/users/:id` | none | Reset password | `callDialog` (`resetDialog`) |
| `ui/users.js` | Unlock | Action on `#/users/:id`, for a locked account | none | Unlock | `callDialog` (`unlockDialog`) |
| `ui/users.js` | Edit | Action on `#/users/:id` | same form as Add user | Save | `callDialog` (`editDialog`) |
| `ui/users.js` | Block | Action on `#/users/:id` | checkbox "Also stop all their work now" | Block | `callDialog` (`blockDialog`) |
| `ui/users.js` | Unblock | Action on `#/users/:id`, for a blocked account | none | Unblock | `callDialog` (`unblockDialog`) |
| `ui/users.js` | Delete | Action on `#/users/:id` | none | Delete | `callDialog` (`deleteDialog`) |
| `ui/users.js` | Limits | Action on `#/users/:id` | runs at the same time, runs per day, daily budget | Save | `callDialog` (`limitsDialog`) |
| `ui/users.js` | Default limits | Button on `#/users` | same three fields | Save | `callDialog` (`defaultLimitsDialog`) |
| `ui/users.js` | App repositories | Action on `#/users/:id` | repository list | Save | `callDialog` (`appReposDialog`) |
| `ui/users.js` | Reset second factor | Action on `#/users/:id`, for an account with a second factor | none | Reset second factor | `callDialog` (`secondFactorDialog`) |
| `ui/watcher-form.js` | Add a watcher | Add a watcher on `#/watchers` | id, repository, source, flow, label, every, max per tick, enabled, variables | Save watcher | `modal` (`repoWatcherDialog`) |
| `ui/watcher-form.js` | Edit watcher (repository) | Edit on a watcher card | same; id is fixed | Save watcher | `modal` (`repoWatcherDialog` with `existing`) |
| `ui/watcher-form.js` | Add the monitor | Add the monitor on `#/watchers` | id, every, enabled | Save watcher | `modal` (`monitorDialog`) |
| `ui/watcher-form.js` | Edit watcher (monitor) | Edit on the monitor card | same; id is fixed | Save watcher | `modal` (`monitorDialog` with `existing`) |

## Native dialogs

The browser's own `confirm` (yes or no) and `prompt` (one line of text). They cannot be styled and give no way to show a server error.

| File:line | Kind | Text | Action it guards |
|---|---|---|---|
