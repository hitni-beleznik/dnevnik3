#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export WEB_PORT="${VERIFY_WEB_PORT:-43179}"
export PUBLIC_ORIGIN="http://localhost:$WEB_PORT"
export DEMO_TEST_PUSH=1
export COMPOSE_PROJECT_NAME=dnevnik-v2-verify
export COMPOSE_FILE=compose.yaml:deploy/compose.verify.yaml
mkdir -p test-results
cleanup() {
  result=$?
  if [[ $result != 0 ]]; then docker compose logs --no-color >test-results/compose.log 2>&1 || true; fi
  docker compose down -v --remove-orphans
  exit "$result"
}
trap cleanup EXIT
node --test tests/unit.test.mjs | tee test-results/unit.log
docker compose up -d --build
for ((attempt=0; attempt<60; attempt++)); do
  if curl -fsS "$PUBLIC_ORIGIN/readyz" > /dev/null && curl -fsS "$PUBLIC_ORIGIN/parent/readyz" > /dev/null; then break; fi
  if (( attempt == 59 )); then exit 1; fi
  sleep 1
done
node --test tests/integration.test.mjs | tee test-results/integration.log

docker_bin=$(command -v docker)
compose_bin=$(docker info --format '{{range .ClientInfo.Plugins}}{{if eq .Name "compose"}}{{.Path}}{{end}}{{end}}')
docker run --rm --init --network host --ipc host   --user "$(id -u):$(id -g)" --group-add "$(stat -c '%g' /var/run/docker.sock)"   -e PUBLIC_ORIGIN -e COMPOSE_PROJECT_NAME -e COMPOSE_FILE -e WEB_PORT -e DEMO_TEST_PUSH   -e HOME=/tmp   -v "$PWD:$PWD" -w "$PWD"   -v /var/run/docker.sock:/var/run/docker.sock   -v "$docker_bin":/usr/local/bin/docker:ro   -v "$compose_bin":/usr/local/lib/docker/cli-plugins/docker-compose:ro   mcr.microsoft.com/playwright:v1.58.2-noble@sha256:6446946a1d9fd62d9ae501312a2d76a43ee688542b21622056a372959b65d63d   node node_modules/@playwright/test/cli.js test | tee test-results/playwright.log

bash tests/schema/schema-test.sh >test-results/schema.log 2>&1 || {
  tail -80 test-results/schema.log
  exit 1
}
tail -7 test-results/schema.log
