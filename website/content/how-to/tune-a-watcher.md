---
title: "How to check and tune a watcher"
description: "Check a watcher with Check my setup, undo a change under Recent changes, see on the Trends page whether it helped, and learn what the controller may change."
slug: tune-a-watcher
order: 8
group: "Configure and extend"
time: "PT10M"
---

This page is for admins who want to know that a watcher is set up well, and to change it with a way back. Each change of a repository watcher is kept for undo, with some limits (see step 4). When you are done, you know how to check a watcher, undo a change and see whether a change made the work better.

## Before you start

- You are signed in as an admin.
- A repository has a watcher (see [Let the Foundry build your GitHub issues](/how-to/github-issues/)).

## Steps

### 1. Open the watcher's page

Choose **Repositories**, open the repository, and open the watcher in its **Watchers** section.

### 2. Press Check my setup

**Check my setup** looks for wrong or risky values in the watcher and lists each one with its reason. It makes one AI call (at most 0.30 USD) and saves nothing. A watcher with no wrong or risky values shows "No wrong or risky values found."

### 3. Preview a fix, then apply it or cancel

A finding may offer **Preview fix**. The preview shows the change the same way **Save watcher** does. **Apply fix** saves it, and **Cancel** saves nothing.

### 4. Look at Recent changes, and undo one

Every change of a watcher is kept with who made it, when and why. **Recent changes** lists them. **Undo** puts the earlier value back exactly. An undo is a change too, so it can be undone. From the terminal:

```bash
scf admin settings-history
scf admin settings-undo <id>
```

Limits:

- Undo is refused when the watcher changed after that change. Undo the newer one first. It is also refused when the change was undone already.
- A change whose value looks like a secret keeps only the names of the settings, so it cannot be undone.
- The newest 200 changes are kept. Older ones cannot be undone.
- Settings in `config.yaml` have no backup yet, so they cannot be undone.

### 5. See whether a change helped

Open **Administration** → **Trends**. The period you pick (7, 14 or 30 days) applies to the step measures only: it compares the last days with the same number of days before. The list of setting changes always covers the last 30 days, with the failed share, the median time and the slot wait before and after. The same numbers are in the terminal (`scf monitor changes` takes its own day count, 30 by default):

```bash
scf monitor changes
scf monitor steps
```

The answer is "unclear" when there are too few steps to tell.

### 6. Know what the controller may change

The controller sorts each setting into a tier. Tier 1 settings (such as how many tests run at once, or a timeout) may be changed within a safe range and within limits, and only while the controller is on. Tier 2 settings change only after you approve a preview, on a card with **Approve** or **Dismiss**. Tier 3 settings (commands, gates, branches, secrets) are never changed. Nothing offers suggestions yet, so no card shows in a current install.

You can turn the controller off for the whole Foundry with the setting `controller.enabled`, or for one repository with **Turn off** on the repository's page.

## Check that it worked

- **Check my setup** lists findings, or says "No wrong or risky values found."
- A change you applied shows under **Recent changes**, and **Undo** puts it back.
- The **Trends** page lists the change with a verdict.

## Next steps

- [User guide: The Watchers page](/guide/#the-watchers-page-admins)
- [User guide: The Trends page](/guide/#the-trends-page)
- [User guide: Settings: controller](/guide/#settings-controller)
- [Write a flow that works well in a watcher](/flow-format/#your-flow-in-a-watcher)
