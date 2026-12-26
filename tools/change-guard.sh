#!/bin/sh
# The change rules of the guard and final_guard steps of the story flows, and of `factory-check guard` (tools/gate-checks.mjs):
# something changed, no forbidden path, no disabled or removed tests, and (with `docs`) the required docs were updated.
# One script for all of them, so the verdicts cannot drift apart.
#   change-guard.sh [docs]
# Env: FACTORY_VAR_FORBIDDEN_PATHS, FACTORY_VAR_DOCS_REQUIRED (with `docs`), FACTORY_GIT (the git to use; default `git`).
# Prints the findings, or `guard ok: N files changed`.
# Exit 0 when all is well, 1 when a rule is broken, 2 when git could not show the whole change (not checked; never a pass).
git_bin="${FACTORY_GIT:-git}"
# A git step that fails (a full disk, a locked index) could hide a change: then the guard does not pass.
unchecked() { echo "guard: not checked — git $1 failed (exit $2); a change could be hidden (a full disk or a locked index?), so the guard does not pass"; exit 2; }
"$git_bin" add -A -N >/dev/null 2>&1 || unchecked "add -N" $?
changed=$("$git_bin" diff HEAD --name-only) || unchecked "diff --name-only" $?
[ -n "$changed" ] || { echo "no changes were made"; exit 1; }
bad=0
for p in $FACTORY_VAR_FORBIDDEN_PATHS; do
  hits=$(printf '%s\n' "$changed" | grep "^$p" || true)
  [ -n "$hits" ] && { echo "changes in forbidden path $p:"; printf '%s\n' "$hits"; bad=1; }
done
patch=$("$git_bin" diff HEAD -U0) || unchecked "diff -U0" $?
added=$(printf '%s\n' "$patch" | grep '^+' | grep -v '^+++' || true)
removed=$(printf '%s\n' "$patch" | grep '^-' | grep -v '^---' || true)
# (the two annotation names are split, so this file does not trip the very rule it holds)
skips=$(printf '%s\n' "$added" | grep -E '@Dis''abled|@Ig''nore\b|\.skip\(|\bxit\(|\bxdescribe\(|@pytest\.mark\.skip|t\.Skip\(' || true)
[ -n "$skips" ] && { echo "tests were disabled or skipped:"; printf '%s\n' "$skips"; bad=1; }
pat='@Test\b|@ParameterizedTest|\bit\(|\btest\(|def test_'
rt=$(printf '%s\n' "$removed" | grep -Ec "$pat" || true); at=$(printf '%s\n' "$added" | grep -Ec "$pat" || true)
[ "$rt" -gt "$at" ] && { echo "tests were removed ($rt removed, $at added)"; bad=1; }
if [ "$1" = docs ]; then
  for f in $FACTORY_VAR_DOCS_REQUIRED; do
    printf '%s\n' "$changed" | grep -qx "$f" || { echo "documentation not updated: $f"; bad=1; }
  done
fi
[ "$bad" = 0 ] && echo "guard ok: $(printf '%s\n' "$changed" | wc -l | tr -d " ") files changed"
exit "$bad"
