#!/bin/sh
# Installs the Spaghetti Code Foundry (SCF) on a Mac, on a Linux machine, or as a server in Docker.
#   curl -fsSL https://raw.githubusercontent.com/MeloMar-IT/spaghetti-code-foundry/main/install.sh | sh -s -- --mode docker
# Read it first if you like: it never uses sudo, never writes outside your home folder and the folder you choose, and
# never sends anything anywhere except to git, npm and Docker. `--dry-run` prints every step and runs none.
set -eu

REPO_URL="${SCF_REPO_URL:-https://github.com/MeloMar-IT/spaghetti-code-foundry.git}"
MODE="auto"; REF="main"; DIR="${SCF_INSTALL_DIR:-$HOME/.local/share/spaghetti-code-foundry}"
BIN="${SCF_BIN_DIR:-$HOME/.local/bin}"; FORCE=0
PORT="4777"; SERVICE=0; RUN_CONTAINERS=0; DRY=0; DATA="${SCF_DATA:-$HOME/.scf-data}"

usage() {
  cat <<'U'
Usage: install.sh [options]
  --mode mac|linux|docker   Where the Foundry runs (default: mac on a Mac, linux on Linux).
                            docker = the server in a Docker container (Compose), built from source.
  --ref <branch|tag>        What to install (default: main).
  --dir <folder>            Where the code goes (default: ~/.local/share/spaghetti-code-foundry).
  --port <number>           Docker mode: the port on this computer (default: 4777).
  --bin-dir <folder>        Where the scf command is linked (default: ~/.local/bin).
  --force                   Replace an scf command that belongs to another install.
  --service                 Mac and Linux: keep it running (a login agent, or a systemd user service)
                            and install its helper timers. Docker does this by itself.
  --run-containers          Docker mode: every run in its own container. Builds the host side as well,
                            and keeps the data in --data.
  --data <folder>           Docker mode with --run-containers: the data folder (default: ~/.scf-data).
  --dry-run                 Print every step and run none.
  -h, --help                This text.
U
}

while [ $# -gt 0 ]; do
  case "$1" in
    --mode) MODE="${2:?--mode needs mac, linux or docker}"; shift 2 ;;
    --ref) REF="${2:?--ref needs a branch or tag}"; shift 2 ;;
    --dir) DIR="${2:?--dir needs a folder}"; shift 2 ;;
    --port) PORT="${2:?--port needs a number}"; shift 2 ;;
    --bin-dir) BIN="${2:?--bin-dir needs a folder}"; shift 2 ;;
    --force) FORCE=1; shift ;;
    --data) DATA="${2:?--data needs a folder}"; shift 2 ;;
    --service) SERVICE=1; shift ;;
    --run-containers) RUN_CONTAINERS=1; shift ;;
    --dry-run) DRY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "install.sh: unknown option $1" >&2; usage >&2; exit 2 ;;
  esac
done

say() { printf '==> %s\n' "$*"; }
die() { printf 'install.sh: %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }
run() { printf '    $ %s\n' "$*"; [ "$DRY" = 1 ] || "$@"; }

case "$PORT" in ''|*[!0-9]*) die "--port must be a number" ;; esac
[ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ] || die "--port must be between 1 and 65535"
case "$REF" in -*|*[!A-Za-z0-9._/-]*) die "--ref has characters that a branch or tag does not have" ;; esac

OS="$(uname -s)"
if [ "$MODE" = auto ]; then
  case "$OS" in Darwin) MODE=mac ;; Linux) MODE=linux ;; *) die "this system ($OS) is not supported; use --mode docker" ;; esac
fi
case "$MODE" in
  mac) [ "$OS" = Darwin ] || die "--mode mac is for a Mac" ;;
  linux) [ "$OS" = Linux ] || die "--mode linux is for Linux" ;;
  docker) ;;
  *) die "--mode must be mac, linux or docker" ;;
esac

need() { have "$1" || die "$1 is missing. $2"; }
node_ok() {
  have node && have npm || return 1
  [ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -ge 20 ]
}
need_node() {
  node_ok || die "Node.js 20 or newer and npm are needed. $( [ "$OS" = Darwin ] && echo 'Mac: brew install node@22' || echo 'Linux: https://nodejs.org/en/download (or your distribution'"'"'s NodeSource package)')"
}

say "Spaghetti Code Foundry installer: mode $MODE, ref $REF, folder $DIR"
[ "$DRY" = 1 ] && say "dry run: nothing is changed"
need git "Install git first."

fetch_code() {
  if [ -d "$DIR/.git" ]; then
    say "updating the code in $DIR"
    run git -C "$DIR" fetch --quiet origin
    run git -C "$DIR" checkout --quiet "$REF"
    run git -C "$DIR" merge --quiet --ff-only "origin/$REF" 2>/dev/null || true
  else
    say "getting the code into $DIR"
    run mkdir -p "$(dirname "$DIR")"
    run git clone --quiet "$REPO_URL" "$DIR"
    run git -C "$DIR" checkout --quiet "$REF"
  fi
}

build_cli() {
  need_node
  say "building (npm ci, npm run build)"
  [ "$DRY" = 1 ] && { printf '    $ (cd %s && npm ci --no-audit --no-fund && npm run build)\n' "$DIR"; } || (cd "$DIR" && npm ci --no-audit --no-fund >/dev/null && npm run build >/dev/null)
  say "linking the scf command into $BIN"
  if [ -L "$BIN/scf" ] && [ "$(readlink "$BIN/scf")" != "$DIR/dist/cli.js" ] && [ "$FORCE" != 1 ]; then
    die "$BIN/scf already points to $(readlink "$BIN/scf"), another install. Use --bin-dir for a different folder, or --force to replace it."
  fi
  if [ -e "$BIN/scf" ] && [ ! -L "$BIN/scf" ] && [ "$FORCE" != 1 ]; then die "$BIN/scf exists and is not a link made by this installer. Use --bin-dir or --force."; fi
  run mkdir -p "$BIN"
  run ln -sf "$DIR/dist/cli.js" "$BIN/scf"
  run chmod +x "$DIR/dist/cli.js"
  case ":$PATH:" in *":$BIN:"*) ;; *) say "add $BIN to your PATH:  export PATH=\"$BIN:\$PATH\"" ;; esac
}

SCF="$BIN/scf"
FACTORY_HOME_ARG=""

case "$MODE" in
mac|linux)
  fetch_code
  build_cli
  say "checking this computer"
  if [ "$DRY" = 1 ]; then printf '    $ %s doctor --simple\n' "$SCF"; else "$SCF" doctor --simple || say "the check found something to fix; read it above"; fi
  if [ "$SERVICE" = 1 ]; then
    say "keeping the Foundry running"
    if [ "$DRY" = 1 ]; then printf '    $ %s service install\n' "$SCF"; else "$SCF" service install || say "scf service install did not work on this system; start it yourself with: scf serve"; fi
    for h in governor digest housekeeping watchdog; do
      if [ "$DRY" = 1 ]; then printf '    $ %s %s install\n' "$SCF" "$h"; else "$SCF" "$h" install >/dev/null 2>&1 || say "scf $h install did not work; run it yourself later"; fi
    done
  fi
  say "done"
  cat <<N

Next:
  1. cd into a repository and start the Foundry:  scf ui     (http://localhost:4777)
  2. Make the first admin account on that page, or:  scf user create --admin
  3. Sign in the agents: run \`claude\` once, and \`gh auth login\`.
N
  ;;
docker)
  need docker "Install Docker (Docker Desktop on a Mac; Docker Engine with the Compose plugin on Linux)."
  docker compose version >/dev/null 2>&1 || die "Docker Compose is missing ('docker compose version' fails)."
  need openssl "It makes the credential key."
  [ "$DRY" = 1 ] || docker info >/dev/null 2>&1 || die "Docker does not answer. Start Docker and run this again."
  fetch_code
  SHA="$(git -C "$DIR" rev-parse --short HEAD 2>/dev/null || echo dev)"
  TAG="dev-$SHA"
  say "building the server image from this code (the Compose file expects the published name; the image is only on this computer)"
  run docker build -q -t "ghcr.io/melomar-it/spaghetti-code-foundry:$TAG" "$DIR"
  cd "$DIR" 2>/dev/null || [ "$DRY" = 1 ] || die "cannot enter $DIR"
  say "making the credential key (kept in $DIR/scf-credential-key; keep a copy somewhere safe)"
  if [ -f "$DIR/scf-credential-key" ]; then say "it exists; left as it is"; else
    [ "$DRY" = 1 ] && printf '    $ openssl rand -hex 32 > scf-credential-key\n' || { (umask 077; openssl rand -hex 32 > "$DIR/scf-credential-key"); chmod 644 "$DIR/scf-credential-key"; }
  fi
  COMPOSE_FILES="-f compose.yaml"
  ENVFILE="$DIR/.env"
  say "writing $ENVFILE"
  if [ "$DRY" = 1 ]; then printf '    $ write SCF_IMAGE_TAG=%s and SCF_PORT=%s to .env\n' "$TAG" "$PORT"; else
    { echo "SCF_IMAGE_TAG=$TAG"; echo "SCF_PORT=$PORT"; } > "$ENVFILE"
  fi
  if [ "$RUN_CONTAINERS" = 1 ]; then
    say "every run in its own container: the host side"
    FACTORY_HOME_ARG="$DATA"
    build_cli
    run mkdir -p "$DATA"
    run chmod 700 "$DATA"
    if [ "$DRY" = 1 ]; then printf '    $ add containers.runs: on to %s/config.yaml\n' "$DATA"; else
      [ -f "$DATA/config.yaml" ] || printf 'containers:\n  runs: on\n' > "$DATA/config.yaml"
      grep -q "^containers:" "$DATA/config.yaml" || printf 'containers:\n  runs: on\n' >> "$DATA/config.yaml"
    fi
    say "building the run image on this computer (scf images build)"
    if [ "$DRY" = 1 ]; then printf '    $ FACTORY_HOME=%s %s images build --from-source\n' "$DATA" "$SCF"; else FACTORY_HOME="$DATA" "$SCF" images build --from-source; fi
    if [ "$DRY" = 1 ]; then printf '    $ write SCF_DATA, SCF_UID, SCF_GID to .env\n'; else
      { echo "SCF_DATA=$DATA"; echo "SCF_UID=$(id -u)"; echo "SCF_GID=$(id -g)"; } >> "$ENVFILE"
    fi
    COMPOSE_FILES="-f compose.yaml -f compose.containers.yaml"
    # On Linux a container reaches this computer through the gateway of the Docker bridge, not through 127.0.0.1
    ADDR=127.0.0.1
    if [ "$(uname -s)" = Linux ]; then ADDR=$(docker network inspect bridge -f '{{(index .IPAM.Config 0).Gateway}}' 2>/dev/null || true); [ -n "$ADDR" ] || ADDR=172.17.0.1; fi
    say "installing the container service on this computer ($ADDR:4780); it comes back after a restart and makes the token in $DATA/containers/token"
    if [ "$DRY" = 1 ]; then printf '    $ FACTORY_HOME=%s %s containers install --tcp %s:4780\n' "$DATA" "$SCF" "$ADDR"; else
      if ! FACTORY_HOME="$DATA" "$SCF" containers install --tcp "$ADDR:4780"; then
        say "it could not be installed to start by itself; starting it now, start it again after a restart"
        FACTORY_HOME="$DATA" nohup "$SCF" containers --tcp "$ADDR:4780" > "$DATA/containers-service.log" 2>&1 &
      fi
      i=0; while [ ! -f "$DATA/containers/token" ] && [ $i -lt 30 ]; do sleep 1; i=$((i+1)); done
      [ -f "$DATA/containers/token" ] || die "the container service did not start; see $DATA/containers/service.log"
    fi
  fi
  say "starting the server (docker compose up -d --build)"
  if [ "$DRY" = 1 ]; then printf '    $ docker compose %s up -d --build\n' "$COMPOSE_FILES"; else
    # shellcheck disable=SC2086
    (cd "$DIR" && docker compose $COMPOSE_FILES up -d --build)
    say "waiting until it is healthy (up to 3 minutes)"
    i=0; ok=0
    while [ $i -lt 36 ]; do
      s="$(cd "$DIR" && docker compose $COMPOSE_FILES ps --format '{{.Health}}' 2>/dev/null | head -1)"
      [ "$s" = healthy ] && { ok=1; break; }
      sleep 5; i=$((i+1))
    done
    [ "$ok" = 1 ] || die "the server is not healthy yet; look at: cd $DIR && docker compose logs"
  fi
  say "done"
  cat <<N

The server answers on http://localhost:$PORT (this computer only).
  1. Open it and make the first admin account, or:  cd $DIR && docker compose exec scf scf user create --admin
  2. Keep a copy of $DIR/scf-credential-key outside this computer: without it the stored credentials cannot be read.
  3. Stop: cd $DIR && docker compose $COMPOSE_FILES down   (your data stays in $( [ "$RUN_CONTAINERS" = 1 ] && echo "$DATA" || echo "the Docker volume scf_scf-data"))
N
  ;;
esac
