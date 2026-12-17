#!/usr/bin/env bash
# One-click update, end to end on a real Docker Engine: the required test of the compose-smoke job in
# .github/workflows/ci.yml, and it runs the same way on a developer machine.
#
#   docker compose build app            # or any other way to get a runtime image of this tree
#   deploy/update-smoke.sh              # BASE_IMAGE=spoor-memory:local by default
#
# It starts a local registry:2, publishes three "releases" made from BASE_IMAGE (0.9.1, 0.9.2 and a 0.9.3 that
# exits at start), points SPOOR_UPDATER_IMAGE_REPO at that registry and the server's update check at a stand-in
# for deploy/latest-release.json, and drives the update the way the web UI does: an instance admin posts to
# /api/v1/status/update/start, so preflight, pull, the pre-update backup, apply and the health wait all run.
#   1. compose commands work without the `updater` profile and without the secret, and the instance runs so
#   2. with the profile: the app holds no Docker socket, the updater refuses a wrong secret, the server refuses
#      an anonymous caller and a version that is not the announced one
#   3. 0.9.1 -> 0.9.2 succeeds: the run is readable under the maintenance gate and a page load there gets the
#      web app, 0.9.2 answers, the backup and both audit rows exist, no _spoor_prev and no worker is left, the
#      updater itself was refreshed and the server has the updater's own outcome
#   4. `docker compose up -d` afterwards recreates nothing
#   5. app and updater equal what compose itself creates (normalised inspect, against --force-recreate)
#   6. 0.9.2 -> 0.9.3 rolls back: 0.9.2 answers again in the same container, the run says why and names the
#      backup, :latest points at 0.9.2 again, the image of 0.9.3 is gone, the last words of the failed
#      container are in the updater's log, `docker compose up -d` recreates nothing
#   7. nothing of the app's environment is in the updater's log or state file
# Everything it creates lives under the compose project $PROJECT (default spoorupd-smoke) and is removed on
# exit; KEEP=1 keeps it for a look. Needs docker with compose, curl and openssl.
set -euo pipefail
cd "$(dirname "$0")/.."

BASE_IMAGE="${BASE_IMAGE:-spoor-memory:local}"
PROJECT="${PROJECT:-spoorupd-smoke}"
REG_NAME="${PROJECT}-registry"
REG_PORT="${REG_PORT:-5599}"
HTTP_PORT="${HTTP_PORT:-39011}"
REPO="localhost:${REG_PORT}/spoor-memory"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/spoorupd.XXXXXX")"
ADMIN_PW=smoke-test-password-1
V1=0.9.1 V2=0.9.2 V3=0.9.3
BASE="http://127.0.0.1:${HTTP_PORT}"
ORIGIN="http://localhost:${HTTP_PORT}"
JAR="$WORK/cookies"

log() { printf '\n== %s\n' "$*"; }
die() { printf '\nFAILED: %s\n' "$*" >&2; exit 1; }

docker image inspect "$BASE_IMAGE" >/dev/null 2>&1 \
  || die "no image $BASE_IMAGE: run \`docker compose build app\` first, or set BASE_IMAGE"

# .env as an operator who did not opt in has it; the second file adds the two settings that switch the feature on
cat > "$WORK/plain.env" <<EOF
POSTGRES_PASSWORD=$(openssl rand -hex 24)
POSTGRES_APP_PASSWORD=$(openssl rand -hex 24)
SPOOR_ADMIN_EMAIL=admin@example.com
SPOOR_ADMIN_PASSWORD=${ADMIN_PW}
SPOOR_IMAGE=${REPO}:latest
SPOOR_HTTP_PORT=${HTTP_PORT}
SPOOR_HTTP_BIND=127.0.0.1
SPOOR_PUBLIC_URL=${ORIGIN}
SPOOR_UPDATE_URL=http://relfile:8080/latest.json
EOF
{ cat "$WORK/plain.env"; printf 'SPOOR_UPDATER_SECRET=%s\nCOMPOSE_PROFILES=updater\n' "$(openssl rand -hex 32)"; } > "$WORK/updater.env"
cat > "$WORK/override.yml" <<EOF
services:
  updater: # the updater must accept the local registry instead of ghcr.io
    environment:
      SPOOR_UPDATER_IMAGE_REPO: ${REPO}
  relfile: # stands in for deploy/latest-release.json on GitHub, which the server's update check reads
    image: ${BASE_IMAGE}
    entrypoint: ["node", "-e", "require('http').createServer((q,s)=>{try{s.setHeader('content-type','application/json');s.end(require('fs').readFileSync('/tmp/latest.json'))}catch{s.statusCode=404;s.end()}}).listen(8080)"]
    healthcheck: { disable: true }
EOF
ENV_FILE="$WORK/plain.env"
dc() { docker compose -p "$PROJECT" --env-file "$ENV_FILE" -f docker-compose.yml -f "$WORK/override.yml" "$@"; }

# Start, then wait for `app` only (and `db`, which it depends on). Some Compose versions refuse a bare `up --wait`
# when a service has no healthcheck ("has no healthcheck configured"), and `updater` and `relfile` have none.
up_wait() {
  dc up -d "$@"
  dc up -d --wait --wait-timeout 600 app
}

cleanup() {
  code=$?
  trap - EXIT
  ENV_FILE="$WORK/updater.env"
  if [[ "$code" != 0 ]]; then
    log "logs"
    dc logs --no-color --tail 80 app updater 2>/dev/null || true
    docker ps -a --filter "name=${PROJECT}" --format '{{.Names}}\t{{.Status}}\t{{.Image}}' || true
  fi
  if [[ "${KEEP:-0}" = 1 ]]; then echo "KEEP=1: left running ($WORK)"; exit "$code"; fi
  log "cleanup"
  dc down -v --remove-orphans >/dev/null 2>&1 || true
  # worker containers carry no compose labels; a _spoor_prev container carries them but `down` may miss it
  docker ps -aq --filter "label=spoor.updater.project=${PROJECT}" | xargs -r docker rm -f >/dev/null 2>&1 || true
  docker ps -aq --filter "label=com.docker.compose.project=${PROJECT}" | xargs -r docker rm -f >/dev/null 2>&1 || true
  docker rm -f -v "$REG_NAME" >/dev/null 2>&1 || true
  docker image rm -f "${REPO}:latest" "${REPO}:${V1}" "${REPO}:${V2}" "${REPO}:${V3}" >/dev/null 2>&1 || true
  # an update leaves the previous image behind untagged (by design); here it is one of this test's own
  for i in $(docker images -q --no-trunc -f dangling=true); do
    if docker image inspect -f '{{join .RepoDigests " "}}' "$i" 2>/dev/null | grep -q "${REPO}@"; then
      docker image rm "$i" >/dev/null 2>&1 || true
    fi
  done
  rm -rf "$WORK"
  exit "$code"
}
trap cleanup EXIT

# ---- registry and releases -----------------------------------------------------------------------
log "local registry and releases $V1 $V2 $V3"
docker run -d --name "$REG_NAME" -p "127.0.0.1:${REG_PORT}:5000" registry:2 >/dev/null
release() { # version [extra Dockerfile line]: BASE_IMAGE with another version in package.json and in the label
  docker build -q -t "${REPO}:$1" - >/dev/null <<DOCKERFILE
FROM ${BASE_IMAGE}
USER root
RUN node -e 'const f="/app/package.json",fs=require("fs"),p=JSON.parse(fs.readFileSync(f));p.version=process.argv[1];fs.writeFileSync(f,JSON.stringify(p,null,2))' $1
USER node
LABEL org.opencontainers.image.version=$1
${2:-}
DOCKERFILE
  docker push -q "${REPO}:$1" >/dev/null
}
for _ in $(seq 1 30); do curl -fsS -o /dev/null "http://127.0.0.1:${REG_PORT}/v2/" 2>/dev/null && break; sleep 1; done
release "$V1"
release "$V2"
# a release that cannot start; the updater subcommand still works (the worker runs from this image)
release "$V3" 'CMD ["node", "-e", "console.error(\"smoke: this release cannot start\"); process.exit(1)"]'
docker tag "${REPO}:${V1}" "${REPO}:latest" && docker push -q "${REPO}:latest" >/dev/null
# the Engine must really pull them
docker image rm "${REPO}:${V1}" "${REPO}:${V2}" "${REPO}:${V3}" "${REPO}:latest" >/dev/null

relfile() { # version: what the "release file" announces from now on (a server reads it at its start; the url must be a release page)
  docker exec -i "${PROJECT}-relfile-1" sh -c 'cat > /tmp/latest.json' <<EOF
{"schema":1,"version":"$1","npm":"$1","image":"$1","released_at":"2026-01-01T00:00:00Z","url":"https://github.com/SPECTADO/spoor-memory/releases/tag/v$1"}
EOF
}
healthz() { curl -sS -m 5 "$BASE/healthz" 2>/dev/null || true; }
running_version() { healthz | sed -nE 's/.*"version":"([^"]+)".*/\1/p'; }
login() {
  rm -f "$JAR"
  curl -fsS -m 10 -c "$JAR" -H "Origin: $ORIGIN" -H 'content-type: application/json' \
    -d "{\"email\":\"admin@example.com\",\"password\":\"${ADMIN_PW}\"}" "$BASE/api/v1/auth/login" >/dev/null
}
# both print the body, a newline and the HTTP status (000 when nothing answered)
get() { curl -sS -m 10 -b "$JAR" -w '\n%{http_code}' "$BASE$1" 2>/dev/null || printf '\n000'; }
post() { curl -sS -m 40 -b "$JAR" -H "Origin: $ORIGIN" -H 'content-type: application/json' -w '\n%{http_code}' -d "$2" "$BASE$1" 2>/dev/null || printf '\n000'; }
field() { sed -nE "s/.*\"$1\":\"?([^\",}]*)\"?.*/\1/p" | head -1; }
sql() { docker exec "${PROJECT}-db-1" psql -U spoor -d spoor -At -c "$1"; }
ids() { docker ps -a --no-trunc --filter "label=com.docker.compose.project=${PROJECT}" --format '{{.Names}} {{.ID}}' | sort; }
workers() { docker ps -aq --filter "label=spoor.updater.project=${PROJECT}"; }
no_recreate() { # `docker compose up -d` must find nothing to do
  local before
  before="$(ids)"
  dc up -d 2>&1 | tee "$WORK/up.log"
  if grep -Eq 'Recreate|Creating|Created' "$WORK/up.log"; then die "compose recreated something"; fi
  [[ "$(ids)" = "$before" ]] || { ids; die "container IDs changed after up -d"; }
}

# ---- 1. without the profile and without the secret -----------------------------------------------
log "compose without the updater profile and without the secret"
services="$(dc config --services | sort | tr '\n' ' ')"
[[ "$services" = "app db relfile " ]] || die "without the profile the services are: $services"
dc config -q
dc pull -q app
dc up -d relfile
relfile "$V2"
up_wait
[[ "$(running_version)" = "$V1" ]] || die "expected $V1 to run"
if docker ps -a --format '{{.Names}}' | grep -q "^${PROJECT}-updater-"; then die "an updater runs without the profile"; fi
login
r="$(get /api/v1/status/update)"
echo "$r" | grep -q '"configured":false' || die "the server should report no updater: $r"
r="$(post /api/v1/status/update/start "{\"version\":\"$V2\"}")"
[[ "${r##*$'\n'}" = 404 ]] && echo "$r" | grep -q not_configured || die "start without an updater should be 404 not_configured: $r"
dc ps >/dev/null && dc logs --tail 1 app >/dev/null

# ---- 2. opt in -----------------------------------------------------------------------------------
log "opt in: COMPOSE_PROFILES=updater and SPOOR_UPDATER_SECRET"
ENV_FILE="$WORK/updater.env"
dc pull -q updater
up_wait
[[ "$(running_version)" = "$V1" ]] || die "expected $V1 to run"
if docker inspect --format '{{json .HostConfig.Binds}} {{json .Mounts}}' "${PROJECT}-app-1" | grep -Eq 'docker[^"]*\.sock'; then
  die "the app container holds the Docker socket"
fi
docker run --rm --network "${PROJECT}_updater" --entrypoint node "$BASE_IMAGE" -e \
  'fetch("http://updater:8765/v1/status",{headers:{authorization:"Bearer wrong"}}).then(r=>process.exit(r.status===401?0:1))' \
  || die "the updater did not refuse a wrong secret"
r="$(curl -sS -m 10 -o /dev/null -w '%{http_code}' -H "Origin: $ORIGIN" -H 'content-type: application/json' -d "{\"version\":\"$V2\"}" "$BASE/api/v1/status/update/start")"
[[ "$r" = 401 ]] || die "an anonymous start should be 401, got $r"
login
r="$(post /api/v1/status/update/start "{\"version\":\"$V1\"}")"
echo "$r" | grep -q stale_version || die "stale_version expected: $r"

wait_can_update() { # version: the update check has run and the updater's preflight passes
  local r=""
  for _ in $(seq 1 60); do
    r="$(get /api/v1/status/update)"
    if echo "$r" | grep -q "\"latest\":\"$1\"" && echo "$r" | grep -q '"can_update":true'; then return 0; fi
    sleep 3
  done
  die "can_update for $1 never came: $r"
}
# Polls the run like the progress dialog does until the server answers with a finished run again, printing each
# change; the last line it prints is the run. The run route must have answered while the gate was on.
follow() {
  local last="" saw_run_under_gate=0 saw_page_under_gate=0 r body code line me page who
  local end=$((SECONDS + 900))
  while [[ $SECONDS -lt $end ]]; do
    r="$(get /api/v1/status/update/run)"; code="${r##*$'\n'}"; body="${r%$'\n'*}"
    if [[ "$code" = 200 ]]; then
      line="$(echo "$body" | field state)/$(echo "$body" | field phase)/$(echo "$body" | field updater_phase)"
    else
      line="http $code $(healthz | field status)"
    fi
    if [[ "$line" != "$last" ]]; then echo "  run: $line" >&2; last="$line"; fi
    me="$(get /api/v1/status)"
    if [[ "${me##*$'\n'}" = 503 ]] && echo "$me" | grep -q '"maintenance"' && [[ "$code" = 200 ]]; then
      saw_run_under_gate=1
      # a reload in the middle of the update: the web app and the one call it starts with, not the word "maintenance"
      page="$(get /admin/status)"; who="$(get /api/v1/me)"
      if [[ "${page##*$'\n'}" = 200 ]] && echo "$page" | grep -qi '<!doctype html' && [[ "${who##*$'\n'}" = 200 ]]; then saw_page_under_gate=1; fi
    fi
    if [[ "$code" = 200 ]] && ! echo "$body" | grep -q '"state":"running"'; then
      [[ "$saw_run_under_gate" = 1 ]] || die "the run route was never seen answering under the maintenance gate"
      [[ "$saw_page_under_gate" = 1 ]] || die "a page load under the update's maintenance gate did not get the web app and /me"
      echo "$body"; return 0
    fi
    sleep 1
  done
  die "the run did not finish: $r"
}
settle() { # the worker refreshes the updater and is removed after the run is already marked finished
  for _ in $(seq 1 90); do [[ -z "$(workers)" ]] && return 0; sleep 2; done
  die "a worker container is left: $(workers)"
}

# ---- 3. successful update ------------------------------------------------------------------------
log "update $V1 -> $V2 through the server"
wait_can_update "$V2"
relfile "$V3" # the next server (0.9.2) reads it at its start
before="$(ids)"
r="$(post /api/v1/status/update/start "{\"version\":\"$V2\"}")"; echo "$r"
[[ "${r##*$'\n'}" = 202 ]] || die "start: $r"
run="$(follow)"; echo "$run"
echo "$run" | grep -q '"state":"succeeded"' || die "expected succeeded"
[[ "$(running_version)" = "$V2" ]] || die "expected $V2 to run"
backup="$(echo "$run" | field backup_id)"
echo "$backup" | grep -Eq -- '-pre-update$' || die "no pre-update backup in the run: $backup"
get /api/v1/backups | grep -q "$backup" || die "the pre-update backup is not listed"
get /api/v1/status | tail -1 | grep -q 200 || die "the session did not survive the update"
audit="$(sql "SELECT action FROM audit_log WHERE action LIKE 'instance.update%' ORDER BY id" | tr '\n' ' ')"
[[ "$audit" = "instance.update_start instance.update " ]] || die "audit rows: $audit"
settle
after="$(ids)"; echo "$after"
if echo "$after" | grep -q _spoor_prev; then die "a _spoor_prev container is left"; fi
[[ "$(echo "$before" | grep -- '-app-1 ')" != "$(echo "$after" | grep -- '-app-1 ')" ]] || die "app was not replaced"
[[ "$(echo "$before" | grep -- '-updater-1 ')" != "$(echo "$after" | grep -- '-updater-1 ')" ]] || die "updater was not refreshed"
[[ "$(echo "$before" | grep -- '-db-1 ')" = "$(echo "$after" | grep -- '-db-1 ')" ]] || die "db was touched"
# the updater writes its outcome last, with its warnings; the new server fetches it then
r="$(get /api/v1/status/update/run)"
for _ in $(seq 1 30); do echo "$r" | grep -q '"updater_phase":"succeeded"' && break; sleep 2; r="$(get /api/v1/status/update/run)"; done
echo "$r" | grep -q '"updater_phase":"succeeded"' || die "the server never got the updater's outcome: $r"
echo "$r" | grep -q '"warnings":\[\]' || die "the update finished with warnings: $r"
dc logs --no-color updater 2>&1 | grep -q 'updater refreshed' || die "the updater log does not say it was refreshed"

# ---- 4. compose sees nothing to do ---------------------------------------------------------------
log "docker compose up -d recreates nothing"
no_recreate

# ---- 5. equal to a compose-created container -----------------------------------------------------
log "normalised inspect equals a compose-created container"
normalise() { # container -> stable JSON without what differs between any two containers
  docker inspect "$1" | docker run --rm -i --entrypoint node "$BASE_IMAGE" -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const c = JSON.parse(s)[0], short = c.Id.slice(0, 12)
      for (const k of ["Id", "Created", "State", "ResolvConfPath", "HostnamePath", "HostsPath", "LogPath", "GraphDriver", "ExecIDs", "RestartCount", "Args", "Path"]) delete c[k]
      if (c.Config.Hostname === short) c.Config.Hostname = "<short id>"
      // compose adds this one only to a container that replaces another (--force-recreate below), never to a first one
      delete c.Config.Labels["com.docker.compose.replace"]
      const n = c.NetworkSettings
      for (const k of ["SandboxID", "SandboxKey"]) delete n[k]
      for (const e of Object.values(n.Networks)) {
        for (const k of ["EndpointID", "IPAddress", "MacAddress", "Gateway", "GlobalIPv6Address", "IPv6Gateway"]) delete e[k]
        e.DNSNames = (e.DNSNames || []).filter((x) => x !== short).sort()
        e.Aliases = (e.Aliases || []).filter((x) => x !== short).sort()
      }
      c.Config.Env = (c.Config.Env || []).sort()
      // compose emits binds in no fixed order, and Docker Desktop rewrites the socket path on some creates
      const sock = (x) => x.replace("/run/host-services/docker.proxy.sock", "/var/run/docker.sock")
      c.HostConfig.Binds = (c.HostConfig.Binds || []).map(sock).sort()
      c.Mounts = (c.Mounts || []).map((m) => ({ ...m, Source: sock(m.Source || "") })).sort((a, b) => a.Destination.localeCompare(b.Destination))
      const sort = (v) => Array.isArray(v) ? v.map(sort) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])])) : v
      console.log(JSON.stringify(sort(c), null, 1))
    })'
}
normalise "${PROJECT}-app-1" > "$WORK/app.updater.json"
normalise "${PROJECT}-updater-1" > "$WORK/upd.updater.json"
up_wait --force-recreate app updater >/dev/null 2>&1
normalise "${PROJECT}-app-1" > "$WORK/app.compose.json"
normalise "${PROJECT}-updater-1" > "$WORK/upd.compose.json"
[[ -s "$WORK/app.updater.json" ]] && [[ -s "$WORK/upd.updater.json" ]] || die "the normalised inspect is empty"
diff -u "$WORK/app.compose.json" "$WORK/app.updater.json" || die "app differs from a compose-created container"
diff -u "$WORK/upd.compose.json" "$WORK/upd.updater.json" || die "updater differs from a compose-created container"
[[ "$(running_version)" = "$V2" ]] || die "expected $V2 after the compose recreate"

# ---- 6. rollback ---------------------------------------------------------------------------------
log "update $V2 -> $V3 (exits at start) rolls back"
login
wait_can_update "$V3"
v2_image="$(docker inspect --format '{{.Image}}' "${PROJECT}-app-1")"
before="$(ids)"
r="$(post /api/v1/status/update/start "{\"version\":\"$V3\"}")"; echo "$r"
[[ "${r##*$'\n'}" = 202 ]] || die "start: $r"
run="$(follow)"; echo "$run"
echo "$run" | grep -q '"state":"failed"' || die "expected failed"
echo "$run" | grep -Eq '"error_code":"(crash_loop|exited)"' || die "expected crash_loop or exited"
echo "$run" | field backup_id | grep -Eq -- '-pre-update$' || die "the failed run lost its backup name"
[[ "$(running_version)" = "$V2" ]] || die "expected $V2 to answer again after the rollback"
get /api/v1/status | tail -1 | grep -q 200 || die "maintenance is still on after the rollback"
audit="$(sql "SELECT action FROM audit_log WHERE action LIKE 'instance.update%' ORDER BY id" | tail -2 | tr '\n' ' ')"
[[ "$audit" = "instance.update_start instance.update_failed " ]] || die "audit rows after the rollback: $audit"
settle
[[ "$(ids)" = "$before" ]] || { ids; die "containers differ after the rollback"; }
[[ "$(docker image inspect --format '{{.Id}}' "${REPO}:latest")" = "$v2_image" ]] || die ":latest does not point at $V2 again"
# the release that failed leaves no image behind, and its last words are kept
for _ in $(seq 1 15); do docker image inspect "${REPO}:${V3}" >/dev/null 2>&1 || break; sleep 2; done
if docker image inspect "${REPO}:${V3}" >/dev/null 2>&1; then die "the image of the failed release $V3 is still tagged"; fi
dc logs --no-color updater 2>&1 | grep -q 'smoke: this release cannot start' || die "the failed container's log is not in the updater's log"
no_recreate
# a finished run does not block the next one
get /api/v1/status/update | grep -q '"can_update":true' || die "the updater refuses after a rollback: $(get /api/v1/status/update)"

# ---- 7. nothing of the app's environment in the updater's log or state ---------------------------
log "no app secrets in the updater log or the state file"
# the state file is 0600 and owned by root, like the updater
state="$(docker run --rm --user 0:0 -v "${PROJECT}_spoor-updater-state:/state:ro" --entrypoint cat "$BASE_IMAGE" /state/update-state.json)"
echo "$state" | grep -q '"phase": "rolled_back"' || die "unexpected state file: $state"
ulog="$(dc logs --no-color updater 2>&1)"
alog="$(dc logs --no-color app 2>&1)"
for name in POSTGRES_PASSWORD POSTGRES_APP_PASSWORD SPOOR_ADMIN_PASSWORD SPOOR_UPDATER_SECRET; do
  value="$(sed -n "s/^${name}=//p" "$WORK/updater.env")"
  if printf '%s\n%s\n' "$state" "$ulog" | grep -qF "$value"; then die "$name leaked into the updater log or state"; fi
  if echo "$alog" | grep -qF "$value"; then die "$name leaked into the app log"; fi
done
if printf '%s\n%s\n' "$state" "$ulog" | grep -q 'DATABASE_URL'; then die "the app environment leaked into the updater log or state"; fi

log "OK"
