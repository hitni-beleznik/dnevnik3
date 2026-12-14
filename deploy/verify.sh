#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export WEB_PORT="${VERIFY_WEB_PORT:-43179}"
export PUBLIC_ORIGIN="http://localhost:$WEB_PORT"
export DEMO_TEST_PUSH=1
export MAILPIT_PORT="${VERIFY_MAILPIT_PORT:-43180}"
export MAIL_LINK_KEY=$(openssl rand -hex 32)
export COMPOSE_PROJECT_NAME="${VERIFY_PROJECT_NAME:-dnevnik3-verify${D3_RUN_ID:+-$D3_RUN_ID}}"
export VERIFY_OUTPUT="${VERIFY_OUTPUT:-test-results/verify${D3_RUN_ID:+-$D3_RUN_ID}}"
export DNEVNIK3_APP_IMAGE="$COMPOSE_PROJECT_NAME-app" DNEVNIK3_DB_IMAGE="$COMPOSE_PROJECT_NAME-db"
export COMPOSE_FILE="compose.yaml:deploy/compose.verify.yaml${VERIFY_COMPOSE_EXTRA:+:$VERIFY_COMPOSE_EXTRA}"
mkdir -p "$VERIFY_OUTPUT"
export VERIFY_REDACTION_FILE="$VERIFY_OUTPUT/.redaction-patterns"
(umask 077; : >"$VERIFY_REDACTION_FILE")
cleanup() {
  result=$?
  if [[ $result != 0 ]]; then docker compose logs --no-color >"$VERIFY_OUTPUT/compose.log" 2>&1 || true; fi
  docker compose down -v --remove-orphans
  rm -f "$VERIFY_REDACTION_FILE"
  exit "$result"
}
trap cleanup EXIT

wait_for_api() {
  for ((attempt=0;attempt<60;attempt++)); do
    if docker compose exec -T api-staff node -e "Promise.all(['api-staff','api-parent'].map(async h=>{if (!(await fetch('http://'+h+':8080/readyz')).ok) process.exitCode=1}))" >/dev/null 2>&1; then return; fi
    sleep 1
  done
  return 1
}

bash deploy/verify-security.sh source
node --test tests/unit.test.mjs tests/static.test.mjs tests/m2.test.mjs | tee "$VERIFY_OUTPUT/unit.log"
docker compose down -v --remove-orphans
export PARENT_ORIGIN="$PUBLIC_ORIGIN"
docker compose up -d --build
wait_for_api
bash deploy/verify-security.sh bundle
docker compose exec -T pg-primary psql -X -v ON_ERROR_STOP=1 -U postgres -f - <tests/schema/m2-council.sql 2>&1 | tee "$VERIFY_OUTPUT/schema-m2.log"
node --test tests/integration.test.mjs | tee "$VERIFY_OUTPUT/integration.log"
docker compose logs --no-color >"$VERIFY_OUTPUT/compose-integration.log"
bash deploy/verify-security.sh logs "$VERIFY_OUTPUT/compose-integration.log"

if [[ ${D3_BELGRADE_SEED:-0} == 1 ]]; then
  fixture=(-v "scale=${D3_BELGRADE_SCALE:-1}")
else
  fixture=(-v scale=1 -v verify_fixture=1)
  export D3_BELGRADE_COMPACT=1
fi
docker compose exec -T pg-primary psql -X -v ON_ERROR_STOP=1 -U postgres "${fixture[@]}" -f /project/seed/belgrade.sql | tee "$VERIFY_OUTPUT/belgrade-seed.log"
docker compose exec -T pg-primary psql -X -v ON_ERROR_STOP=1 -U postgres -f /project/tests/schema/oversight-audit.sql 2>&1 | tee "$VERIFY_OUTPUT/oversight-audit.log"
docker compose exec -T pg-primary psql -X -v ON_ERROR_STOP=1 -U postgres -f /project/seed/benchmark-belgrade.sql | tee "$VERIFY_OUTPUT/belgrade-benchmark.log"
docker compose exec -T pg-primary psql -X -v ON_ERROR_STOP=1 -U postgres -f /project/seed/benchmark-oversight-change.sql 2>&1 | tee "$VERIFY_OUTPUT/oversight-change.log"
node seed/benchmark-belgrade.mjs | tee "$VERIFY_OUTPUT/belgrade-http.log"

docker_bin=$(command -v docker)
compose_bin=$(docker info --format '{{range .ClientInfo.Plugins}}{{if eq .Name "compose"}}{{.Path}}{{end}}{{end}}')
export PARENT_ORIGIN="http://parent.localhost:$WEB_PORT"
for project in mobile desktop; do
  docker compose down -v --remove-orphans
  docker compose up -d --no-build
  wait_for_api
  docker run --rm --init --network host --ipc host \
    --user "$(id -u):$(id -g)" --group-add "$(stat -c '%g' /var/run/docker.sock)" \
    -e DNEVNIK3_APP_IMAGE -e DNEVNIK3_DB_IMAGE -e PUBLIC_ORIGIN -e PARENT_ORIGIN -e COMPOSE_PROJECT_NAME -e COMPOSE_FILE -e WEB_PORT -e DEMO_TEST_PUSH \
    -e MAILPIT_PORT -e MAIL_LINK_KEY -e VERIFY_OUTPUT -e VERIFY_REDACTION_FILE -e HOME=/tmp -v "$PWD:$PWD" -w "$PWD" \
    -v /var/run/docker.sock:/var/run/docker.sock -v "$docker_bin":/usr/local/bin/docker:ro \
    -v "$compose_bin":/usr/local/lib/docker/cli-plugins/docker-compose:ro \
    mcr.microsoft.com/playwright:v1.58.2-noble@sha256:6446946a1d9fd62d9ae501312a2d76a43ee688542b21622056a372959b65d63d \
    node node_modules/@playwright/test/cli.js test --project "$project" | tee "$VERIFY_OUTPUT/browser-$project.log"
  docker compose logs --no-color >"$VERIFY_OUTPUT/compose-$project.log"
  bash deploy/verify-security.sh logs "$VERIFY_OUTPUT/compose-$project.log"
done

for ((attempt=0;attempt<15;attempt++)); do
  anchored=$(docker compose exec -T pg-primary psql -XAt -U postgres -c     'select coalesce(bool_and(app.verify_audit_chain(stream_id,school_year_id,stream_kind)),false) from app.audit_tips')
  if [[ $anchored == t ]]; then break; fi
  if (( attempt == 14 )); then echo 'Audit worker did not publish every current tip' >&2; exit 1; fi
  sleep 1
done
backup=$(bash deploy/backup.sh)
bash deploy/restore-test.sh "$backup" | tee "$VERIFY_OUTPUT/restore.log"
docker compose down -v --remove-orphans
bash tests/schema/schema-test.sh >"$VERIFY_OUTPUT/schema.log" 2>&1 || {
  tail -80 "$VERIFY_OUTPUT/schema.log"
  exit 1
}
tail -7 "$VERIFY_OUTPUT/schema.log"
