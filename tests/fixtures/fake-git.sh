#!/bin/sh
# Stand-in for git in a step that signs in with a stored token: the https address $FAKE_GIT_URL is the local remote
# $FAKE_GH_REMOTE. It logs the GIT_ALLOW_PROTOCOL it was started with to $FAKE_GIT_LOG, then runs the real git ($FAKE_GIT_REAL),
# which may use the file protocol for that one rewrite.
# More switches (the local mirror tests):
#   FAKE_GIT_COMMAND_LOG  a file: one line per call, "<subcommand> <arguments>" with the address replaced by <url>; never the environment
#   FAKE_GIT_OFFLINE      the address points to a closed port on this computer: "Failed to connect … Connection refused"
#   FAKE_GIT_REFUSE       a fetch or ls-remote answers "Authentication failed" (exit 128)
# The server's own git calls (the run diff) run with a clean environment: no $FAKE_*; then use the next git on PATH.
if [ -z "$FAKE_GIT_REAL" ]; then
  here=$(dirname "$0")
  PATH=$(printf %s "$PATH" | tr ':' '\n' | grep -vxF "$here" | paste -sd: -)
  FAKE_GIT_REAL=$(command -v git)
fi
echo "allow=$GIT_ALLOW_PROTOCOL" >> "${FAKE_GIT_LOG:-/dev/null}"
# the command log: the subcommand and its arguments, without -c and -C options
if [ -n "$FAKE_GIT_COMMAND_LOG" ]; then
  skip=0; line=""
  for a in "$@"; do
    if [ "$skip" -gt 0 ]; then skip=$((skip - 1)); continue; fi
    case "$a" in -c|-C) skip=1; continue ;; esac
    for u in $FAKE_GIT_URL; do [ "$a" = "$u" ] && a="<url>"; done
    line="$line $a"
  done
  echo "${line# }" >> "$FAKE_GIT_COMMAND_LOG"
fi
if [ -n "$FAKE_GIT_REFUSE" ]; then
  sub=""; skip=0
  for a in "$@"; do
    if [ "$skip" -gt 0 ]; then skip=$((skip - 1)); continue; fi
    case "$a" in -c|-C) skip=1; continue ;; esac
    sub=$a; break
  done
  case "$sub" in fetch|ls-remote) echo "fatal: Authentication failed for 'https://github.com/'" >&2; exit 128 ;; esac
fi
# $FAKE_GIT_URL may hold several addresses, separated by spaces.
target=$FAKE_GH_REMOTE
[ -n "$FAKE_GIT_OFFLINE" ] && target=https://127.0.0.1:1/offline/
for u in $FAKE_GIT_URL; do set -- -c "url.$target.insteadOf=$u" "$@"; done
if [ -n "$FAKE_GIT_OFFLINE" ]; then GIT_ALLOW_PROTOCOL=file:https exec "$FAKE_GIT_REAL" "$@"; fi
GIT_ALLOW_PROTOCOL=file exec "$FAKE_GIT_REAL" "$@"
