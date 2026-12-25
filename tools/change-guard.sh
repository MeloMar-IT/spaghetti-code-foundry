#!/bin/sh
# The change rules of the guard and final_guard steps of the story flows, and of `factory-check guard` (tools/gate-checks.mjs):
# something changed, no forbidden path, no disabled or removed tests, and (with `docs`) the required docs were updated.
# One script for all of them, so the verdicts cannot drift apart.
#   change-guard.sh [docs]
# Env: FACTORY_VAR_FORBIDDEN_PATHS, FACTORY_VAR_DOCS_REQUIRED (with `docs`), FACTORY_GIT (the git to use; default `git`).
# Prints the findings, or `guard ok: N files changed`. Exit 0 when all is well, 1 otherwise.
git_bin="${FACTORY_GIT:-git}"
"$git_bin" add -A -N >/dev/null 2>&1 || true
changed=$("$git_bin" diff HEAD --name-only)
[ -n "$changed" ] || { echo "no changes were made"; exit 1; }
bad=0
for p in $FACTORY_VAR_FORBIDDEN_PATHS; do
  hits=$(printf '%s\n' "$changed" | grep "^$p" || true)
  [ -n "$hits" ] && { echo "changes in forbidden path $p:"; printf '%s\n' "$hits"; bad=1; }
done
added=$("$git_bin" diff HEAD -U0 | grep '^+' | grep -v '^+++' || true)
removed=$("$git_bin" diff HEAD -U0 | grep '^-' | grep -v '^---' || true)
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
