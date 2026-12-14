#!/usr/bin/env bash
# Run only public demo specs on a disposable, independently named deployment.
set -euo pipefail
export QA_PUBLIC_DEMO=1
: "${D3_RUN_ID:?Set a unique run ID}" "${D3_DEMO_NETWORK_PREFIX:?Set a free IPv4 network prefix}"
export QA_OUTPUT="${QA_OUTPUT:-test-results/qa-public-$D3_RUN_ID}"
mkdir -p "$QA_OUTPUT"
export QA_PUBLIC_DEMO_ENV=$(realpath "$QA_OUTPUT/.public-demo.env")
export PUBLIC_ORIGIN="http://localhost:${QA_WEB_PORT:-43279}"
export PARENT_ORIGIN="http://parent.localhost:${QA_WEB_PORT:-43279}"

if [[ ${QA_REUSE:-0} != 1 || ! -f $QA_PUBLIC_DEMO_ENV ]]; then
  (
    umask 077
    cat >"$QA_PUBLIC_DEMO_ENV" <<CONFIG
D3_RUN_ID=$D3_RUN_ID
D3_DEMO_NETWORK_PREFIX=$D3_DEMO_NETWORK_PREFIX
D3_DEMO_PROXY_IP=$D3_DEMO_NETWORK_PREFIX.65
WEB_PORT=${QA_WEB_PORT:-43279}
PUBLIC_ORIGIN=$PUBLIC_ORIGIN
PARENT_ORIGIN=$PARENT_ORIGIN
MAIL_LINK_KEY=$(openssl rand -hex 32)
CONFIG
  )
fi

cleanup() {
  result=$?
  deploy/demo-stack.sh "$QA_PUBLIC_DEMO_ENV" logs --no-color >"$QA_OUTPUT/compose.log" 2>&1 || true
  if [[ ${QA_KEEP:-0} != 1 ]]; then
    deploy/demo-stack.sh "$QA_PUBLIC_DEMO_ENV" down -v --remove-orphans
    rm -f "$QA_PUBLIC_DEMO_ENV" "$QA_PUBLIC_DEMO_ENV.reset.lock"
  fi
  exit "$result"
}
trap cleanup EXIT
if [[ ${QA_REUSE:-0} != 1 ]]; then
  deploy/demo-stack.sh "$QA_PUBLIC_DEMO_ENV" down -v --remove-orphans
  deploy/demo-stack.sh "$QA_PUBLIC_DEMO_ENV" up -d --build --wait --wait-timeout 180
fi

docker_bin=$(command -v docker)
compose_bin=$(docker info --format '{{range .ClientInfo.Plugins}}{{if eq .Name "compose"}}{{.Path}}{{end}}{{end}}')
docker run --rm --init --network host --ipc host \
  --user "$(id -u):$(id -g)" --group-add "$(stat -c '%g' /var/run/docker.sock)" \
  -e D3_DEMO_NETWORK_PREFIX -e QA_PUBLIC_DEMO -e QA_PUBLIC_DEMO_ENV -e PUBLIC_ORIGIN -e PARENT_ORIGIN -e QA_OUTPUT \
  -e HOME=/tmp -v "$PWD:$PWD" -w "$PWD" \
  -v /var/run/docker.sock:/var/run/docker.sock -v "$docker_bin":/usr/local/bin/docker:ro \
  -v "$compose_bin":/usr/local/lib/docker/cli-plugins/docker-compose:ro \
  mcr.microsoft.com/playwright:v1.58.2-noble@sha256:6446946a1d9fd62d9ae501312a2d76a43ee688542b21622056a372959b65d63d \
  node node_modules/@playwright/test/cli.js test -c tests/qa/playwright.config.mjs public-demo.spec.mjs "$@" | tee "$QA_OUTPUT/qa.log"
