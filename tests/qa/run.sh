#!/usr/bin/env bash
# QA suite runner (`pnpm qa`). Same pattern as deploy/verify.sh: a separate
# Compose project with a fresh database, the push sink from compose.verify.yaml,
# and Chromium from the pinned Playwright image.
#
#   pnpm qa                      whole suite, both viewports, then tear down
#   pnpm qa f01                  only specs whose file name matches "f01"
#   pnpm qa --project mobile     one viewport
#   QA_KEEP=1 pnpm qa            leave the stack running afterwards
#   QA_REUSE=1 pnpm qa           reuse a stack left by QA_KEEP=1 (no rebuild, same data)
set -euo pipefail
cd "$(dirname "$0")/../.."
if [[ ${QA_PUBLIC_DEMO:-0} == 1 ]]; then
  exec bash tests/qa/run-public-demo.sh "$@"
fi
export WEB_PORT="${QA_WEB_PORT:-43189}"
export PUBLIC_ORIGIN="http://localhost:$WEB_PORT"
export PARENT_ORIGIN="http://parent.localhost:$WEB_PORT"
export DEMO_TEST_PUSH=1
export MAILPIT_PORT="${QA_MAILPIT_PORT:-43190}"
export COMPOSE_PROJECT_NAME="${QA_PROJECT_NAME:-dnevnik3-qa${D3_RUN_ID:+-$D3_RUN_ID}}"
export DNEVNIK3_APP_IMAGE="$COMPOSE_PROJECT_NAME-app" DNEVNIK3_DB_IMAGE="$COMPOSE_PROJECT_NAME-db"
export COMPOSE_FILE="compose.yaml:deploy/compose.verify.yaml${QA_COMPOSE_EXTRA:+:$QA_COMPOSE_EXTRA}"
export QA_OUTPUT="${QA_OUTPUT:-test-results/qa${D3_RUN_ID:+-$D3_RUN_ID}}"
mkdir -p "$QA_OUTPUT"
if [[ ${QA_EID:-0} == 1 ]]; then
  key="$QA_OUTPUT/.eid-test.pem"
  if [[ ${QA_REUSE:-0} != 1 || ! -f $key ]]; then
    (umask 077; openssl genpkey -quiet -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$key")
  fi
  export QA_EID_KEY_PATH=$(realpath "$key")
  export D3_EID_PUBLIC_KEY=$(openssl pkey -in "$key" -pubout | base64 -w0)
  export COMPOSE_FILE="$COMPOSE_FILE:tests/qa/compose.eid.yaml"
fi
jisp_file="$QA_OUTPUT/.jisp-key.pem"
if [[ ${QA_REUSE:-0} != 1 || ! -f $jisp_file ]]; then
  (umask 077; openssl genpkey -quiet -algorithm ED25519 -out "$jisp_file")
fi
export QA_JISP_KEY_PATH=$(realpath "$jisp_file")
export D3_JISP_SIGNING_KEY=$(base64 -w0 "$jisp_file")
key_file="$QA_OUTPUT/.mail-link-key"
if [[ ${QA_REUSE:-0} == 1 && -f $key_file ]]; then
  MAIL_LINK_KEY=$(<"$key_file")
else
  MAIL_LINK_KEY=$(openssl rand -hex 32)
  (umask 077; printf '%s' "$MAIL_LINK_KEY" >"$key_file")
fi
export MAIL_LINK_KEY

cleanup() {
  result=$?
  docker compose logs --no-color >"$QA_OUTPUT/compose.log" 2>&1 || true
  if [[ ${QA_KEEP:-0} != 1 ]]; then
    docker compose down -v --remove-orphans
    rm -f "$key_file" "$QA_OUTPUT/.eid-test.pem" "$jisp_file"
  fi
  exit "$result"
}
trap cleanup EXIT

wait_for_api() {
  for ((attempt=0;attempt<90;attempt++)); do
    if docker compose exec -T api-staff node -e "Promise.all(['api-staff','api-parent'].map(async h=>{if (!(await fetch('http://'+h+':8080/readyz')).ok) process.exitCode=1}))" >/dev/null 2>&1; then return; fi
    sleep 1
  done
  echo 'The API did not become ready' >&2
  return 1
}

if [[ ${QA_REUSE:-0} != 1 ]]; then
  docker compose down -v --remove-orphans
  docker compose up -d --build
else
  docker compose up -d --no-build
fi
wait_for_api
if [[ ${QA_BELGRADE_SEED:-0} == 1 ]]; then
  docker compose exec -T pg-primary psql -X -v ON_ERROR_STOP=1 -U postgres -v scale="${QA_BELGRADE_SCALE:-1}" -f /project/seed/belgrade.sql
fi

docker_bin=$(command -v docker)
compose_bin=$(docker info --format '{{range .ClientInfo.Plugins}}{{if eq .Name "compose"}}{{.Path}}{{end}}{{end}}')
docker run --rm --init --network host --ipc host \
  --user "$(id -u):$(id -g)" --group-add "$(stat -c '%g' /var/run/docker.sock)" \
  -e DNEVNIK3_APP_IMAGE -e DNEVNIK3_DB_IMAGE -e PUBLIC_ORIGIN -e PARENT_ORIGIN -e COMPOSE_PROJECT_NAME -e COMPOSE_FILE -e WEB_PORT -e DEMO_TEST_PUSH \
  -e MAILPIT_PORT -e MAIL_LINK_KEY -e QA_JISP_KEY_PATH -e D3_EID_PUBLIC_KEY -e QA_EID -e QA_EID_KEY_PATH -e QA_PRIMARY_FAULT -e QA_BELGRADE_SEED -e QA_OUTPUT -e QA_SCREENSHOTS -e HOME=/tmp -v "$PWD:$PWD" -w "$PWD" \
  -v /var/run/docker.sock:/var/run/docker.sock -v "$docker_bin":/usr/local/bin/docker:ro \
  -v "$compose_bin":/usr/local/lib/docker/cli-plugins/docker-compose:ro \
  mcr.microsoft.com/playwright:v1.58.2-noble@sha256:6446946a1d9fd62d9ae501312a2d76a43ee688542b21622056a372959b65d63d \
  node node_modules/@playwright/test/cli.js test -c tests/qa/playwright.config.mjs "$@" | tee "$QA_OUTPUT/qa.log"
