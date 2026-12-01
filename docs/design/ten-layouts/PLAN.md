# Ten layouts: plan, screen map and conflict register

Reference: SCF implementation handoff 1.0 (30 November 2026), design specification 1.3. All 40 mode and style-guide
PNG hashes matched `SCF-Reference-Manifest.json`. The reference files are not copied here or changed.
Source revision: `edd108a307b8b6b51716484c6b751806ecb154a8`. Routes and capabilities: [COVERAGE.md](COVERAGE.md).

**Status: all ten layouts are built and selectable. None is claimed as an exact match of its references.**

| What | State |
|---|---|
| 30 pictured screens | Built on real data. Captured at 1504 x 870 with side-by-side and difference images; compared by eye over two correction rounds. No pixel score was judged. |
| Behaviour | `tests/browser/layouts-checks.ts`: 346 checks passed, none failed, on the seeded server (see below). |
| Other routes | Derived: the existing page inside the layout's navigation and colours. Not visually reviewed one by one. |

What the behaviour checks cover, for each layout: a user account is offered Simple and Advanced only and gets no
Administration by address or API; Simple keeps the Changes gateway; the view switch works; the selected change holds
the run page's own buttons, once; Approve opens the existing dialog from the keyboard; Tab reaches the view switch;
Simple, Advanced and Admin draw without sideways page scrolling at 390, 768, 1280 and 1504 px, the last also in
Dark with Compact and a saved look. Once overall: choosing and leaving a layout in Appearance, and one real approval
that changed the run on the server.

**Differences from the references (all layouts unless named)**

- Wording and values are real: SCF's own sentences and button names, full repository names, short times, US dollars.
- Kept, though not pictured: Search, account menu, health badge, repository switcher, repository path (rail, admin),
  the count beside Today, "See what happened", links to counters a screen does not picture, and everything the page
  had below the pictured area (My projects, run header and tabs, the other overview cards). Pages therefore scroll.
- Run actions are **Approve**, **Reject** and **Stop this change…**. Reject is not relabelled "Ask for changes".
  On Today the plan's button is "Check the plan", which opens the existing decision.
- Studio shows no sample website: a result panel says where Try it runs. Its Today checks are read-only text.
- Concierge shows no chat transcript or input: Help, "Describe a change", and Ask Foundry's own button when enabled.
- "While you were away" is "Latest activity" and lists current work. Atlas shows "Published this week" instead of
  "Ideas saved". "Checks you can understand" shows only the run's real checks, with their existing controls.
- Workspace controls show access, runs and capacity, queue, watchers and the latest audit entry. Autonomy and
  Safety pause rows are left out.
- Headings that claimed a state follow the data (Signal, Playroom, Workbench). Storyboard reads "Every change has a
  path." because SCF's wording rule forbids "story". The workspace name reads "Workspace".
- Font sizes, line breaks and vertical positions differ in places by more than antialiasing. Some secondary buttons
  and cards are narrower or taller than drawn. Playroom text uses the dark `secondary_ink` (conflict 1).
- Dark variants of light layouts, and light variants of Studio and Signal, are derived. No mockup shows them.

**Not verified:** screen readers, text enlargement, a measured reduced-motion check (the rule is in the CSS),
tablet and phone layouts by eye beyond Hearth, each Look separately in each layout (Bento with Dark and Compact was
used), cross-tab layout changes in a real browser, an enabled Ask Foundry, a project preview, plugin pages, the
`ui.redesign` Work view, and the derived routes one by one. The per-layout mobile rules are only partly applied:
panels stack in one column with the decision first; there are no Studio, Concierge or Workbench phone tabs.

Run: `node --import tsx tests/browser/layouts-checks.ts` and
`node --import tsx tests/browser/layouts-compare.ts <reference mockups folder> <output folder> all`. They use
`tests/browser/layouts-server.ts`, because `tests/browser/server.ts` does not start outside Vitest at this revision.
The existing `npm run test:ui` suite was not run for the same reason. Fixtures exist only in these two files.

## How it is built

- One app. Routing, API calls, permissions and renderers stay shared. A layout adds no server code.
- `layout` joins theme, density and look in `ui/prefs.js` (same per-account browser record, same cross-tab events).
  No `layout` key means the default, Hearth (changed after the first release, where it meant the current interface).
  A chosen "Current" is stored as `layout: "current"`. A record from the first release without a key cannot be told
  apart from one that never chose, so it shows Hearth too.
- `<html data-layout="…">` selects a layout. Without it, every existing style applies as before.
- Each layout has: native tokens, a shell (navigation, top bar, view switch, Appearance), and adapters for the three
  pictured screens (Today or selected change; selected change at Plan or ready to check; Administration overview).
  Adapters draw from the same data and call the same actions as the current pages. Other routes are *derived*: the
  existing page inside the layout's shell and tokens.
- All ten are listed in `OFFERED_LAYOUTS`.

### Appearance compatibility

| Saved | Effect inside a new layout |
|---|---|
| Layout | Owns geometry. "Current" keeps today's interface, including Look arrangements. |
| Look | By default the layout's own colours are used ("Layout default"). The saved Look is kept untouched. Choosing "My look" applies its colours and type; the Simple home keeps the layout's arrangement. |
| Theme | The saved System, Light or Dark choice always wins over a layout's native palette. |
| Density | Unchanged. |
| View, role | Unrelated to layout. The server enforces the role. |

Older browsers or tabs that do not know `layout` drop it the next time they write preferences. Theme, density and
look survive.

## Order of work

1. Audit, coverage matrix, this plan. **Done.**
2. Preference foundation and brand assets. **Preference done.**
3. Hearth shell and its three screens; side-by-side and difference comparison; correct drift. **Done.**
4. The other nine layouts, three screens each, same comparison. **Done.**
5. Derived routes, mobile rules, keyboard, themes, density, permission checks, evidence. **Partly done; see Not verified.**

Comparison runs on the seeded server in `tests/browser/` (temporary data, fake agents), at 1504 × 870, scale 1,
theme Light (Dark for Studio and Signal), density Comfortable, look Layout default. Fixtures live in tests only.

## Screen map

Fixture ids and exact entity bindings are filled in when each screen is built. "Candidate" is not a verified binding.

| Layout | Simple (view `simple`) | Advanced (view `advanced`) | Admin (role admin, view `admin`) |
|---|---|---|---|
| hearth | `#/home`: counters, next decision, changes, help | `#/runs/:id` at Plan: stages, plan, details, checks | `#/operations` |
| launchpad | `#/home`: three outcome tiles, still moving, help | `#/runs/:id` at Plan: counters, plan, details | `#/operations` |
| storyboard | `#/repos/:id` or `#/home` with the selected change at Plan | `#/runs/:id` at Plan | `#/operations` |
| workbench | `#/home` with selected change: list, plan, help and activity | `#/runs/:id` at Plan: list, plan, inspector | `#/operations` |
| studio | `#/repos/:id`, change ready to check: preview and checks | `#/runs/:id`, ready to check | `#/operations` |
| fieldnotes | `#/home`: decision, ledger, notes | `#/runs/:id` with ledger and technical notes | `#/operations` |
| signal | `#/home`: counters, decision, activity, active changes | `#/runs/:id` at Plan | `#/operations` |
| playroom | `#/home`: start block, your turn, in progress | `#/runs/:id` at Plan | `#/operations` |
| concierge | selected change at Plan: Help or Ask Foundry beside the plan | `#/runs/:id` with Help or Ask Foundry | `#/operations` |
| atlas | `#/home`: mosaic, recent work, help | `#/runs` portfolio: mosaic and table | `#/operations` |

Simple compositions that show a selected plan or preview under "Today" use the existing Simple Today, project and
change flow. The Advanced Changes route is not opened to Simple.

## Conflict register

Authority follows contract §2: current code for behaviour and access, the PNG for composition, the specification for
tokens.

| # | Conflict | Resolution | Needs a decision? |
|---|---|---|---|
| 1 | Playroom `secondary` `#CDE6D6` is drawn as text on light surfaces ("Your turn", "Plan ready", ticks, evidence link, active icons). Contrast on white is 1.32:1. | Use `secondary_ink` `#173D2A` (12.09:1 on white, 10.02:1 on `#FCE8BC`) for text and icons; keep `#CDE6D6` as a fill only. Visible difference on Playroom screens. | **Yes, to confirm** |
| 2 | Mockups omit Search, the account menu, the Health chip, Ask Foundry, the pause switch, the repository context switcher and plugin links. | Keep all of them (derived placement). Each pictured screen differs where they appear. | No |
| 3 | Open Sans, Noto Serif and DejaVu are the reference fonts. The pack has no font files, and SCF's tests banned `@font-face`. | Downloaded with the owner's permission and served from `ui/layouts/fonts/` with their licences: Open Sans and Noto Serif variable fonts from `google/fonts` at `3be84ecb1cb6`, DejaVu 2.37 from its official release. The test rule now allows `@font-face` only in `ui/layouts/fonts.css`, for files this server serves. | No |
| 4 | Every mockup shows Simple, Advanced and Admin. | The switch lists only the views the account has, bound to the existing `chooseView` checks. | No |
| 5 | "Name · Owner" and "Owner / administrator": SCF has the roles admin and user. | Show the real name and role. | No |
| 6 | Sample values without a verified source: "€18.40", "12 workers available", "Safety pause", "All actions recorded", "12 checks passed", "Checks you can understand". | Bind each to real data where it exists, in its real currency and unit; otherwise leave it out and record it per screen. Never invent it. | No |
| 7 | Atlas Simple shows "Ideas saved" and several Simple screens show "Open idea". Ideas are gated in Simple. | No Ideas data in Simple; the entry opens the existing Advanced gateway. | No |
| 8 | Atlas Advanced shows an Owner column and a cross-project table. | Only the rows and fields the account may see. | No |
| 9 | Studio shows a sample website and "Mark as checked". Concierge shows a chat transcript. | Real preview, or a plain "no preview" state with a result summary; checks bound to existing human checks and final-version actions. Concierge uses Ask Foundry only when enabled, else Help. | No |
| 10 | Some frames clip content (Hearth Simple third row, Atlas Advanced table). Signal and Playroom Admin truncate "Waiting for approval". | The page scrolls and status text wraps. | No |
| 11 | The style guides ask for 44 px controls; some drawn controls are smaller. | Match the drawn size at 1504 px; use 44 px targets on narrow screens. | No |
| 12 | The server's content policy forbids inline styles and scripts. | All layout styling is in same-origin CSS files. The policy is unchanged. | No |
| 13 | The logo and character in `ui/` differ from the supplied originals. | Add the supplied JPGs, unaltered, for the new layouts. This repository is public: confirm the art may be published before any push. | **Yes, before pushing** |
| 14 | Storyboard's heading "Every change has a story." breaks SCF's tested wording rule (no "story"). | "Every change has a path." | **Yes, to confirm** |
| 15 | Mockups label the decision "Approve plan" / "Ask for changes". SCF's second action is Reject, which runs the flow's rejection path. | Keep the real names. | **Yes, if you want other wording** |
