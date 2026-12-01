# Ten layouts: route and capability coverage

Source revision: `edd108a307b8b6b51716484c6b751806ecb154a8` (origin/main, 30 November 2026). This is the audited
baseline of the handoff pack, so no newer routes need reconciling. Route data comes from `ui/ia.js`.
**39 registered routes.** Views are presentation only; the server decides every call by role
(`src/server/permissions.ts`). The only server change is two static content types (`.jpg`, `.ttf`) in `src/server/http.ts`.

## Routes

| Route | Path | Roles | Views | Existing renderer (shared by every layout) | Reference | Verification |
|---|---|---|---|---|---|---|
| home | `#/home` | admin, user | Simple, Advanced, Admin | renderHome / renderSimpleHome / renderAdminHome | Supplied reference | Not verified in any new layout |
| setup | `#/setup` | admin, user | Simple, Advanced, Admin | renderSetupCheck | Derived | Not verified in any new layout |
| agents | `#/agents` | admin, user | Simple, Advanced, Admin | renderOnboardingAgents | Derived | Not verified in any new layout |
| start-guide | `#/start-guide` | user | Simple, Advanced | renderOnboardingGuide | Derived | Not verified in any new layout |
| help | `#/help` | admin, user | Simple, Advanced, Admin | renderSimpleHelp | Derived | Not verified in any new layout |
| change | `#/change/:id` | admin, user | Simple, Advanced, Admin | renderSimpleChange | Supplied reference | Not verified in any new layout |
| board | `#/board` | admin | Admin | renderBoard / renderWork | Derived | Not verified in any new layout |
| board-repo | `#/board/:id` | admin | Admin | renderBoard / renderWork | Derived | Not verified in any new layout |
| epics | `#/epics` | admin, user | Advanced, Admin | renderEpics | Derived | Not verified in any new layout |
| epic | `#/epics/:id` | admin, user | Advanced, Admin | renderEpic | Derived | Not verified in any new layout |
| refinement | `#/refinement` | admin, user | Advanced, Admin | renderRefinement | Derived | Not verified in any new layout |
| refinement-backlog | `#/refinement/backlog` | admin, user | Advanced, Admin | renderRefinement | Derived | Not verified in any new layout |
| refinement-session | `#/refinement/:id` | admin, user | Advanced, Admin | renderRefinement | Derived | Not verified in any new layout |
| start | `#/start` | admin, user | Simple, Advanced, Admin | renderStart | Derived | Not verified in any new layout |
| runs | `#/runs` | admin, user | Advanced, Admin | renderRunsList / renderMyRuns | Derived | Not verified in any new layout |
| run | `#/runs/:id` | admin, user | Advanced, Admin | renderRunDetail / renderMyRun | Supplied reference | Not verified in any new layout |
| run-changes | `#/runs/:id/changes` | admin, user | Advanced, Admin | renderRunDetail / renderMyRun (changes tab) | Derived | Not verified in any new layout |
| repos | `#/repos` | admin, user | Simple, Advanced, Admin | renderRepos | Derived | Not verified in any new layout |
| repo | `#/repos/:id` | admin, user | Simple, Advanced, Admin | renderRepo / renderSimpleProject | Derived | Not verified in any new layout |
| flows | `#/flows` | admin | Admin | welcome + flow list (app.js) | Derived | Not verified in any new layout |
| flow | `#/flows/:name` | admin | Admin | flowPage.openFlow | Derived | Not verified in any new layout |
| new-flow | `#/new` | admin | Admin | flowPage.openNew | Derived | Not verified in any new layout |
| library | `#/library` | admin | Admin | renderLibrary | Derived | Not verified in any new layout |
| operations | `#/operations` | admin | Admin | renderOperations | Supplied reference | Not verified in any new layout |
| problems | `#/problems` | admin | Admin | renderProblems | Derived | Not verified in any new layout |
| watchers | `#/watchers` | admin | Admin | renderWatchers | Derived | Not verified in any new layout |
| problem | `#/problems/:id` | admin | Admin | renderProblemDetail | Derived | Not verified in any new layout |
| watcher | `#/watchers/:id` | admin | Admin | renderWatcherDetail | Derived | Not verified in any new layout |
| models | `#/models` | admin | Admin | renderModels | Derived | Not verified in any new layout |
| model | `#/models/:name` | admin | Admin | renderModelDetail | Derived | Not verified in any new layout |
| dashboard | `#/dashboard` | admin | Admin | renderDashboard | Derived | Not verified in any new layout |
| users | `#/users` | admin | Admin | renderUsers | Derived | Not verified in any new layout |
| user | `#/users/:id` | admin | Admin | renderUserDetail | Derived | Not verified in any new layout |
| all-repos | `#/all-repos` | admin | Admin | renderAllRepos | Derived | Not verified in any new layout |
| credentials | `#/credentials` | admin | Admin | renderCredentials | Derived | Not verified in any new layout |
| audit | `#/audit` | admin | Admin | renderAudit | Derived | Not verified in any new layout |
| autonomy | `#/autonomy` | admin | Admin | renderAutonomy | Derived | Not verified in any new layout |
| settings | `#/settings` | admin | Admin | renderSettings | Derived | Not verified in any new layout |
| maintenance | `#/maintenance` | admin | Admin | renderMaintenance | Derived | Not verified in any new layout |

Also kept: the alias `#/your-turn` → `#/home` (admin), role-filtered plugin pages `#/plugins/<plugin>/<page>`,
and the off-by-default `ui.redesign` Work view on the Board route.

## Capabilities

Each group in `SCF-Feature-Coverage.txt` stays bound to the renderer above. Layout adapters change composition only:
New change and request review; project pages and repository connections; changes and runs (approve, reject, stop,
retry, resume, evidence, logs); ideas and backlog readiness; releases and epics; Help and Ask Foundry (only when
enabled); onboarding and setup; Board and Work; flows and Library; the twelve Administration destinations;
search, account and repository context; appearance; plugin pages. PLAN.md lists what was verified in the new
layouts. The route table's last column predates that work: only the pictured screens and the checks named in PLAN.md
are verified; every other route is unverified.
