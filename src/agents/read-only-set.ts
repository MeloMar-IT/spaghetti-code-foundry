import { join } from "node:path";
import { TOOLS_DIR } from "../engine/guards.js";

// `allow_commands: [read_only]`: read-only `git` and `gh` checks. Claude's permission rules cannot limit the arguments, so
// two wrappers on the step's PATH do: a `sh` gate for git (every git call goes through it, so no node is started) and
// tools/gh-read-gate.mjs for gh. This is defence in depth: the sandbox and the permission rules stay the real limit.

export const GH_READ_GATE = join(TOOLS_DIR, "gh-read-gate.mjs");
export const READ_ONLY_GH_COMMANDS = ["run list", "run view", "pr view", "issue view", "api"] as const;

/** One word for `sh`, in single quotes. */
export const quote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

export function readOnlyGitRules(): string[] {
  return [
    ...["log", "show", "diff", "status"].flatMap((c) => [`Bash(git ${c})`, `Bash(git ${c} *)`]),
    "Bash(git rev-parse *)",
    "Bash(git ls-remote)",
    "Bash(git ls-remote origin)",
    "Bash(git ls-remote --heads origin)",
    "Bash(git ls-remote --tags origin)",
    "Bash(git branch -r)",
    "Bash(git branch -r -v)",
    "Bash(git branch -r -vv)",
  ];
}

export function readOnlyGhRules(): string[] {
  return READ_ONLY_GH_COMMANDS.flatMap((c) => (c === "api" ? [`Bash(gh ${c} *)`] : [`Bash(gh ${c})`, `Bash(gh ${c} *)`]));
}

// The body of the git wrapper (POSIX sh, no eval). `$real`, `$log` and `$root` are set above it.
// log, show and diff: no --output, no --ext-diff. diff: no --no-index and nothing outside the workspace.
// The option check stops only at `--`: an option may take `--end-of-options` as its value.
const GIT_GATE_BODY = `
idx=0
n=0
mode=
sub=
outer=

hide_url() {
  case $1 in
    *//*@*) out="\${1%%//*}//***@\${1##*@}" ;;
    *) out=$1 ;;
  esac
}

# refuse <reason> <all arguments>: one line in the log (no -c values, no URL passwords), then exit 126
refuse() {
  why=$1
  shift
  line=git
  k=0
  mode=
  for a do
    k=$((k + 1))
    hide_url "$a"
    show=$out
    if [ "$k" -lt "$idx" ]; then
      case $mode in
        config)
          mode=
          case $a in
            *=*) case $show in *=*) show="\${show%%=*}=***" ;; *) show='***' ;; esac ;;
          esac
          ;;
        value) mode= ;;
        *)
          case $a in
            -c|--config-env) mode=config ;;
            --config-env=*=*)
              v=\${show#--config-env=}
              case $v in *=*) show="--config-env=\${v%%=*}=***" ;; *) show='--config-env=***' ;; esac
              ;;
            -C|--git-dir|--work-tree|--namespace|--super-prefix|--attr-source) mode=value ;;
          esac
          ;;
      esac
    fi
    line="$line $show"
  done
  printf '%s\\n' "$(printf '%s' "$line" | LC_ALL=C tr '\\n\\r\\t' '   ' | LC_ALL=C head -c 4000)" >> "$log"
  printf 'git-gate: %s\\n' "$why" >&2
  exit 126
}

core_worktree() {
  case $1 in
    [cC][oO][rR][eE].[wW][oO][rR][kK][tT][rR][eE][eE]|[cC][oO][rR][eE].[wW][oO][rR][kK][tT][rR][eE][eE]=*) outer=core.worktree ;;
  esac
}

inside() {
  case $1 in
    "$root"|"$root"/*) return 0 ;;
  esac
  return 1
}

# check: the global options, the subcommand, then its options
for a do
  n=$((n + 1))
  if [ -z "$sub" ]; then
    case $mode in
      config) mode=; core_worktree "$a"; continue ;;
      value) mode=; continue ;;
    esac
    case $a in
      -c|--config-env) mode=config ;;
      --config-env=*) core_worktree "\${a#--config-env=}" ;;
      --git-dir|--work-tree) outer=$a; mode=value ;;
      --git-dir=*|--work-tree=*) outer=\${a%%=*} ;;
      -C|--namespace|--super-prefix|--attr-source) mode=value ;;
      -*) ;;
      log|show|diff) sub=$a; idx=$n ;;
      *) break ;;
    esac
    continue
  fi
  case $a in
    --) break ;;
  esac
  case \${a%%=*} in
    --o|--ou|--out|--outp|--outpu|--output) refuse "--output is not allowed" "$@" ;;
    --e|--ex|--ext|--ext-|--ext-d|--ext-di|--ext-dif|--ext-diff) refuse "--ext-diff is not allowed" "$@" ;;
    --no-i|--no-in|--no-ind|--no-inde|--no-index)
      if [ "$sub" = diff ]; then refuse "--no-index is not allowed" "$@"; fi
      ;;
  esac
done
[ -n "$sub" ] || exec "$real" "$@"

# diff reads plain files when it is outside a repository or a path is outside it
if [ "$sub" = diff ]; then
  [ -z "$outer" ] || refuse "$outer is not allowed with diff" "$@"
  (
    unset CDPATH
    k=0
    mode=
    for a do
      k=$((k + 1))
      [ "$k" -lt "$idx" ] || break
      case $mode in
        folder)
          mode=
          [ -n "$a" ] || continue
          case $a in /*) d=$a ;; *) d=./$a ;; esac
          # a folder that cannot be entered: git reports it
          cd -P -- "$d" 2>/dev/null || exit 0
          continue
          ;;
        value) mode=; continue ;;
      esac
      case $a in
        -C) mode=folder ;;
        -c|--config-env|--git-dir|--work-tree|--namespace|--super-prefix|--attr-source) mode=value ;;
      esac
    done
    inside "$(pwd -P)" || refuse "the folder is outside the workspace" "$@"
    k=0
    dashes=
    for a do
      k=$((k + 1))
      [ "$k" -gt "$idx" ] || continue
      if [ -z "$dashes" ]; then
        case $a in
          --) dashes=1; continue ;;
          -*) continue ;;
        esac
      fi
      case $a in
        /*|..|../*|*/..|*/../*) refuse "an absolute path or a .. path is not allowed" "$@" ;;
      esac
      [ -e "./$a" ] || continue
      if [ -d "./$a" ]; then
        d=./$a
      else
        case $a in */*) d=./\${a%/*} ;; *) d=. ;; esac
      fi
      inside "$(cd -P -- "$d" 2>/dev/null && pwd -P)" || refuse "a path is outside the workspace" "$@"
    done
  ) || exit $?
fi

# an external diff from the config or the environment must not run
k=0
for a do
  k=$((k + 1))
  shift
  set -- "$@" "$a"
  [ "$k" -ne "$idx" ] || set -- "$@" --no-ext-diff
done
exec "$real" "$@"
`;

/** The git wrapper. `root` is the real path of the workspace, `real` the git outside the wrapper folder. */
export function gitGateScript(o: { real: string; log: string; root: string }): string {
  return `#!/bin/sh\nreal=${quote(o.real)}\nlog=${quote(o.log)}\nroot=${quote(o.root)}\n${GIT_GATE_BODY}`;
}

/** The gh wrapper: tools/gh-read-gate.mjs decides. */
export function ghGateScript(o: { real: string; log: string; node?: string; gate?: string }): string {
  return `#!/bin/sh\nexec ${quote(o.node ?? process.execPath)} ${quote(o.gate ?? GH_READ_GATE)} ${quote(o.log)} ${quote(o.real)} "$@"\n`;
}
