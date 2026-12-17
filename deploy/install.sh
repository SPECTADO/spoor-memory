#!/bin/sh
# Spoor Memory -- deployment helper.
#
# Prepares a ready-to-run deployment directory:
#   docker-compose.yml   the self-contained stack (published images, no bind mounts)
#   .env                 every secret generated for you + your answers (chmod 600)
#
#   curl -fsSL https://raw.githubusercontent.com/SPECTADO/spoor-memory/main/deploy/install.sh | sh
#   sh install.sh --dir /opt/spoor --domain spoor.example.com --admin-email me@example.com --start
#
# Re-running it in the same directory is the upgrade path: the compose file is refreshed and every
# value already in .env is KEPT (the database passwords are applied to the data volume on first start,
# and the secrets key encrypts stored provider keys -- generating new ones would lock you out).
#
# POSIX sh; needs curl or wget (only when not run from a repo checkout) and openssl or /dev/urandom.
set -eu

REPO="SPECTADO/spoor-memory"
REF="${SPOOR_REF:-main}"

DIR=""
DOMAIN=""
DOMAIN_SET=0
PUBLIC_URL=""
HTTP_PORT=""
ADMIN_EMAIL=""
ADMIN_PASSWORD=""
TAG=""
UPDATER=""
SINGLE_FILE=0
START=""
ASSUME_YES=0

usage() {
  cat <<'EOF'
Usage: install.sh [options]

  --dir DIR               target directory (default: ./spoor)
  --domain NAME           public domain -> automatic Let's Encrypt HTTPS through Caddy
                          (needs DNS pointing here + ports 80/443); pass --domain "" for plain HTTP
  --public-url URL        the URL people will type when no --domain is set
                          (default: http://localhost[:port]; e.g. http://192.168.1.10:3000)
  --http-port N           host port of the app (default 3000; with --domain it binds to 127.0.0.1 only)
  --admin-email ADDR      first admin's email (login)
  --admin-password PW     first admin's password, at least 12 characters (default: generated)
  --tag TAG               image tag (default: latest; a release like 0.11.1, or `develop`)
  --updater / --no-updater  enable the one-click update from Admin, Status (default: ask; needs tag latest).
                          It runs a container holding the Docker socket -- see docs/operations.md, section 7
  --single-file           write the values INTO docker-compose.yml, so that one file is all you paste
                          into Portainer & co. (.env is still written, as the record the next run reuses)
  --start / --no-start    run `docker compose up -d` afterwards / don't (default: ask)
  -y, --yes               no questions: defaults for everything not given as an option
  -h, --help              this help

Environment: SPOOR_REF (git ref the compose file is downloaded from, default: main)
EOF
}

die() { printf 'install.sh: %s\n' "$*" >&2; exit 1; }
need_arg() { [ $# -ge 2 ] || die "option $1 needs a value"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --dir) need_arg "$@"; DIR=$2; shift 2 ;;
    --domain) need_arg "$@"; DOMAIN=$2; DOMAIN_SET=1; shift 2 ;;
    --public-url) need_arg "$@"; PUBLIC_URL=$2; shift 2 ;;
    --http-port) need_arg "$@"; HTTP_PORT=$2; shift 2 ;;
    --admin-email) need_arg "$@"; ADMIN_EMAIL=$2; shift 2 ;;
    --admin-password) need_arg "$@"; ADMIN_PASSWORD=$2; shift 2 ;;
    --tag) need_arg "$@"; TAG=$2; shift 2 ;;
    --updater) UPDATER=yes; shift ;;
    --no-updater) UPDATER=no; shift ;;
    --single-file) SINGLE_FILE=1; shift ;;
    --start) START=yes; shift ;;
    --no-start) START=no; shift ;;
    -y|--yes) ASSUME_YES=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "unknown option: $1" ;;
  esac
done

# --- prompting --------------------------------------------------------------------------------
# `curl ... | sh` leaves stdin as the script itself, so questions go through the terminal directly.
TTY=""
if [ "$ASSUME_YES" -eq 0 ]; then
  if [ -t 0 ]; then TTY=/dev/stdin
  elif (: </dev/tty) 2>/dev/null; then TTY=/dev/tty
  fi
fi

# ask VAR "question" "default" -- keeps VAR if already set (by an option), else asks or takes the default.
ask() {
  _var=$1; _q=$2; _def=$3
  eval "_cur=\${$_var}"
  if [ -n "$_cur" ]; then return 0; fi
  if [ -n "$TTY" ]; then
    if [ -n "$_def" ]; then printf '%s [%s]: ' "$_q" "$_def" >&2; else printf '%s: ' "$_q" >&2; fi
    IFS= read -r _ans <"$TTY" || _ans=""
    [ -n "$_ans" ] || _ans=$_def
  else
    _ans=$_def
  fi
  eval "$_var=\$_ans"
}

rand_hex() { # rand_hex BYTES -> 2*BYTES lowercase hex chars
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex "$1"
  else
    od -An -tx1 -N"$1" /dev/urandom | tr -d ' \n'
  fi
}

# --- target directory + existing values -------------------------------------------------------
ask DIR "Install directory" "./spoor"
mkdir -p "$DIR"
ENV_FILE="$DIR/.env"
COMPOSE_FILE="$DIR/docker-compose.yml"

if [ ! -f "$ENV_FILE" ] && [ -f "$COMPOSE_FILE" ]; then
  die "$COMPOSE_FILE exists but $ENV_FILE does not. The secrets of that install would be regenerated and
  no longer match its database volume. Restore the .env (or move the old compose file away for a fresh install)."
fi

# existing KEY -> value already recorded in .env (empty if none)
existing() {
  [ -f "$ENV_FILE" ] || return 0
  sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1
}
# keep VAR KEY -- fill VAR from .env unless an option already set it
keep() {
  eval "_cur=\${$1}"
  [ -n "$_cur" ] || eval "$1=\$(existing $2)"
}

UPGRADE=0
if [ -f "$ENV_FILE" ]; then
  UPGRADE=1
  printf 'Found %s -- keeping its values (upgrade).\n' "$ENV_FILE" >&2
  [ "$DOMAIN_SET" -eq 1 ] || { DOMAIN=$(existing SPOOR_DOMAIN); DOMAIN_SET=1; }
  keep PUBLIC_URL SPOOR_PUBLIC_URL
  keep HTTP_PORT SPOOR_HTTP_PORT
  keep ADMIN_EMAIL SPOOR_ADMIN_EMAIL
  keep ADMIN_PASSWORD SPOOR_ADMIN_PASSWORD
  keep TAG SPOOR_IMAGE_TAG
  if [ -z "$UPDATER" ]; then
    case ",$(existing COMPOSE_PROFILES)," in *,updater,*) UPDATER=yes ;; *) UPDATER=no ;; esac
  fi
  # --domain given on an upgrade changes the public URL too.
  if [ -n "$DOMAIN" ] && [ "$DOMAIN" != "$(existing SPOOR_DOMAIN)" ]; then PUBLIC_URL="https://$DOMAIN"; fi
fi

# --- questions --------------------------------------------------------------------------------
if [ "$DOMAIN_SET" -eq 0 ]; then
  ask DOMAIN "Public domain for automatic HTTPS (empty = plain HTTP: LAN or behind your own proxy)" ""
fi
case "$DOMAIN" in
  *://*|*/*|*" "*) die "--domain takes a bare host name (spoor.example.com), got: $DOMAIN" ;;
esac

ask HTTP_PORT "Host port of the app" "3000"
case "$HTTP_PORT" in ''|*[!0-9]*) die "the port must be a number, got: $HTTP_PORT" ;; esac

if [ -n "$DOMAIN" ]; then
  [ -n "$PUBLIC_URL" ] || PUBLIC_URL="https://$DOMAIN"
else
  ask PUBLIC_URL "URL people will open (scheme://host[:port])" "http://localhost:$HTTP_PORT"
fi
PUBLIC_URL=${PUBLIC_URL%/}
case "$PUBLIC_URL" in
  http://?*|https://?*) ;;
  *) die "the public URL must start with http:// or https://, got: $PUBLIC_URL" ;;
esac

while [ -z "$ADMIN_EMAIL" ]; do
  ask ADMIN_EMAIL "Admin email (your login)" ""
  [ -n "$ADMIN_EMAIL" ] || [ -n "$TTY" ] || die "--admin-email is required without a terminal"
done
case "$ADMIN_EMAIL" in *?@?*) ;; *) die "not an email address: $ADMIN_EMAIL" ;; esac

GENERATED_ADMIN_PW=0
if [ -z "$ADMIN_PASSWORD" ]; then
  ask ADMIN_PASSWORD "Admin password, at least 12 characters (empty = generate one)" ""
  if [ -z "$ADMIN_PASSWORD" ]; then ADMIN_PASSWORD=$(rand_hex 12); GENERATED_ADMIN_PW=1; fi
fi
[ ${#ADMIN_PASSWORD} -ge 12 ] || die "the admin password needs at least 12 characters"

ask TAG "Image tag" "latest"

if [ -z "$UPDATER" ]; then
  if [ "$TAG" = latest ]; then
    _yn=""
    ask _yn "Enable one-click update from the admin UI? It runs a container with the Docker socket (y/N)" "n"
    case "$_yn" in y|Y|yes|YES) UPDATER=yes ;; *) UPDATER=no ;; esac
  else
    UPDATER=no
  fi
fi
[ "$UPDATER" = no ] || [ "$TAG" = latest ] || die "one-click update works only with --tag latest (got: $TAG)"

# Values are written unquoted into .env (and, with --single-file, into YAML): keep them to one plain token.
for _v in "$DOMAIN" "$PUBLIC_URL" "$ADMIN_EMAIL" "$ADMIN_PASSWORD" "$TAG"; do
  case "$_v" in
    *[[:space:]\"\'\$\#\\\`\{\}]*) die "values may not contain whitespace or any of \" ' \$ # \\ \` { } -- got: $_v" ;;
  esac
done

# --- secrets: reuse what .env already has, generate the rest ----------------------------------
secret() { # secret KEY BYTES
  _old=$(existing "$1")
  if [ -n "$_old" ]; then printf '%s' "$_old"; else rand_hex "$2"; fi
}
POSTGRES_PASSWORD=$(secret POSTGRES_PASSWORD 24)
POSTGRES_APP_PASSWORD=$(secret POSTGRES_APP_PASSWORD 24)
SPOOR_SECRETS_KEY=$(secret SPOOR_SECRETS_KEY 32)
UPDATER_SECRET=$(existing SPOOR_UPDATER_SECRET)
if [ "$UPDATER" = yes ] && [ -z "$UPDATER_SECRET" ]; then UPDATER_SECRET=$(rand_hex 32); fi
[ ${#SPOOR_SECRETS_KEY} -eq 64 ] || die "could not generate random secrets (no openssl and no usable /dev/urandom)"

PROFILES=""
[ -z "$DOMAIN" ] || PROFILES="caddy"
[ "$UPDATER" = no ] || PROFILES="${PROFILES:+$PROFILES,}updater"

# --- compose file -----------------------------------------------------------------------------
SCRIPT_DIR=""
case "$0" in */*) SCRIPT_DIR=$(cd "$(dirname "$0")" 2>/dev/null && pwd || true) ;; esac
TMP_COMPOSE="$COMPOSE_FILE.tmp.$$"
trap 'rm -f "$TMP_COMPOSE" "$TMP_COMPOSE.sed" "$TMP_COMPOSE.inlined"' EXIT
if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/docker-compose.yml" ] && grep -q 'spoor-memory' "$SCRIPT_DIR/docker-compose.yml"; then
  cat "$SCRIPT_DIR/docker-compose.yml" >"$TMP_COMPOSE"   # run from a checkout: use the file next to this script
else
  URL="https://raw.githubusercontent.com/$REPO/$REF/deploy/docker-compose.yml"
  if command -v curl >/dev/null 2>&1; then curl -fsSL --proto '=https' --proto-redir '=https' "$URL" -o "$TMP_COMPOSE"
  elif command -v wget >/dev/null 2>&1; then
    # GNU wget can refuse redirects (raw.githubusercontent.com serves this file directly); busybox wget (Alpine) cannot
    if wget --help 2>&1 | grep -q -e '--max-redirect'; then wget -qO "$TMP_COMPOSE" --max-redirect=0 "$URL"
    else wget -qO "$TMP_COMPOSE" "$URL" # NOSONAR shell:S6506: busybox wget has no option to refuse redirects; the URL is https and the result is checked below
    fi
  else die "need curl or wget to download $URL"
  fi
  grep -q '^services:' "$TMP_COMPOSE" || die "downloaded compose file looks wrong ($URL)"
fi

# --- .env -------------------------------------------------------------------------------------
# Variables this script does not manage (anything else already in .env) are carried over untouched.
MANAGED="SPOOR_PUBLIC_URL SPOOR_DOMAIN SPOOR_HTTP_PORT SPOOR_HTTP_BIND SPOOR_TRUST_PROXY SPOOR_IMAGE_TAG COMPOSE_PROFILES SPOOR_ADMIN_EMAIL SPOOR_ADMIN_PASSWORD POSTGRES_PASSWORD POSTGRES_APP_PASSWORD SPOOR_SECRETS_KEY SPOOR_UPDATER_SECRET"
EXTRA=""
if [ -f "$ENV_FILE" ]; then
  _pat=$(printf '%s' "$MANAGED" | tr ' ' '|')
  EXTRA=$(grep -E '^[A-Za-z_][A-Za-z0-9_]*=' "$ENV_FILE" | grep -Ev "^($_pat)=" || true)
fi

umask 077
{
  echo "# Spoor Memory -- generated by deploy/install.sh. KEEP THIS FILE SAFE AND BACKED UP:"
  echo "# the database passwords are applied to the data volume on first start, and SPOOR_SECRETS_KEY"
  echo "# encrypts stored provider API keys and authenticator-app secrets; neither can simply be regenerated."
  echo "# Re-run install.sh in this directory to upgrade (values here are kept)."
  echo
  echo "# --- Public address ---"
  echo "SPOOR_PUBLIC_URL=$PUBLIC_URL"
  echo "SPOOR_HTTP_PORT=$HTTP_PORT"
  if [ -n "$DOMAIN" ]; then
    echo "SPOOR_DOMAIN=$DOMAIN"
    echo "SPOOR_HTTP_BIND=127.0.0.1"
    echo "SPOOR_TRUST_PROXY=private"
  else
    echo "# SPOOR_DOMAIN=spoor.example.com   # with COMPOSE_PROFILES=caddy: automatic Let's Encrypt HTTPS"
    echo "SPOOR_HTTP_BIND=0.0.0.0"
  fi
  echo
  echo "# --- Images and optional services (caddy = HTTPS, updater = one-click update) ---"
  echo "SPOOR_IMAGE_TAG=$TAG"
  echo "COMPOSE_PROFILES=$PROFILES"
  echo
  echo "# --- First admin. Created only while the user table is empty; changing it here later has no effect. ---"
  echo "SPOOR_ADMIN_EMAIL=$ADMIN_EMAIL"
  echo "SPOOR_ADMIN_PASSWORD=$ADMIN_PASSWORD"
  echo
  echo "# --- Generated secrets ---"
  echo "POSTGRES_PASSWORD=$POSTGRES_PASSWORD"
  echo "POSTGRES_APP_PASSWORD=$POSTGRES_APP_PASSWORD"
  echo "SPOOR_SECRETS_KEY=$SPOOR_SECRETS_KEY"
  if [ -n "$UPDATER_SECRET" ]; then echo "SPOOR_UPDATER_SECRET=$UPDATER_SECRET"; fi
  if [ -n "$EXTRA" ]; then
    echo
    echo "# --- Your own additions (carried over) ---"
    printf '%s\n' "$EXTRA"
  fi
} >"$ENV_FILE.tmp.$$"
mv "$ENV_FILE.tmp.$$" "$ENV_FILE"
chmod 600 "$ENV_FILE"

# --- optional: inline every value into the compose file ---------------------------------------
if [ "$SINGLE_FILE" -eq 1 ]; then
  # For each KEY=VALUE in .env replace ${KEY}, ${KEY:-default} and ${KEY:?message} with the value.
  # Variables not in .env keep their ${VAR:-default} form, which Compose resolves on its own.
  # COMPOSE_PROFILES is not a compose-file value: in Portainer & co. set it as a stack variable.
  : >"$TMP_COMPOSE.sed"
  grep -E '^[A-Za-z_][A-Za-z0-9_]*=.' "$ENV_FILE" | while IFS= read -r _line; do
    _k=${_line%%=*}
    _val=$(printf '%s' "${_line#*=}" | sed -e 's/[\\&|]/\\&/g')
    # shellcheck disable=SC2016  # literal ${...}: these are sed patterns, not shell expansions
    printf 's|\\${%s}|%s|g\ns|\\${%s:[-?][^}]*}|%s|g\n' "$_k" "$_val" "$_k" "$_val" >>"$TMP_COMPOSE.sed"
  done
  {
    echo "# GENERATED by deploy/install.sh --single-file: every setting and SECRET is inlined below."
    echo "# Paste this one file into Portainer (Stacks > Add stack > Web editor)."
    [ -z "$PROFILES" ] || echo "# Also set the stack variable COMPOSE_PROFILES=$PROFILES (optional services)."
    echo "# Treat it like a password file. To upgrade, re-run install.sh --single-file (it reuses the .env next to it)."
    echo "#"
    sed -f "$TMP_COMPOSE.sed" "$TMP_COMPOSE"
  } >"$TMP_COMPOSE.inlined"
  mv "$TMP_COMPOSE.inlined" "$TMP_COMPOSE"
fi
mv "$TMP_COMPOSE" "$COMPOSE_FILE"
if [ "$SINGLE_FILE" -eq 1 ]; then chmod 600 "$COMPOSE_FILE"; else chmod 644 "$COMPOSE_FILE"; fi

# --- summary ----------------------------------------------------------------------------------
cat >&2 <<EOF

Done. Deployment prepared in: $DIR
  docker-compose.yml   $( [ "$SINGLE_FILE" -eq 1 ] && echo "self-contained, secrets inlined" || echo "the stack" )
  .env                 settings + generated secrets -- back it up

  Web UI:        $PUBLIC_URL/
  Admin login:   $ADMIN_EMAIL / $( [ "$UPGRADE" -eq 1 ] && [ "$GENERATED_ADMIN_PW" -eq 0 ] && echo "(as recorded in .env)" || echo "$ADMIN_PASSWORD" )
  Services:      db, app$( [ -n "$PROFILES" ] && echo ", $PROFILES" )

Start / upgrade:  cd $DIR && docker compose pull && docker compose up -d
Then create a project in the web UI and, in a repository:
  npm i -g spoor-memory && spoor login --server $PUBLIC_URL --project <slug>
EOF

if [ -z "$START" ]; then
  START=no
  if [ -n "$TTY" ] && command -v docker >/dev/null 2>&1; then
    _yn=""
    ask _yn "Start the stack now? (y/N)" "n"
    case "$_yn" in y|Y|yes|YES) START=yes ;; esac
  fi
fi
if [ "$START" = yes ]; then
  command -v docker >/dev/null 2>&1 || die "docker not found -- install Docker (with the compose plugin) and run: cd $DIR && docker compose up -d"
  (cd "$DIR" && docker compose pull && docker compose up -d)
  printf '\nStarted. The first start takes up to two minutes (migrations, model load). Health: curl -s localhost:%s/healthz\n' "$HTTP_PORT" >&2
fi
