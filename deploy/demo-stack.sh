#!/usr/bin/env bash
# All commands are scoped to this public demo's Compose project.
set -euo pipefail
if (( $# < 2 )); then
  echo "Usage: $0 ENV_FILE COMPOSE_COMMAND [ARGS...]" >&2
  exit 2
fi
env_file=$(realpath -- "$1")
shift
set -a
source "$env_file"
set +a
: "${D3_RUN_ID:?Set D3_RUN_ID}" "${MAIL_LINK_KEY:?Set MAIL_LINK_KEY}"
: "${PUBLIC_ORIGIN:?Set PUBLIC_ORIGIN}" "${PARENT_ORIGIN:?Set PARENT_ORIGIN}"
if [[ ! $D3_RUN_ID =~ ^[a-z0-9][a-z0-9-]*$ || ! ${D3_DEMO_NETWORK_PREFIX:-} =~ ^(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})$ ]] ||
  (( BASH_REMATCH[1]>255 || BASH_REMATCH[2]>255 || BASH_REMATCH[3]>255 )); then
  echo 'Use a lowercase D3_RUN_ID and a free IPv4 network prefix (three octets).' >&2
  exit 2
fi
if [[ ! $MAIL_LINK_KEY =~ ^[[:xdigit:]]{64}$ ]]; then
  echo 'Generate the mail link key with openssl rand -hex 32.' >&2
  exit 2
fi
if [[ ${WEB_PORT:-3000} == 3310 ]]; then
  echo 'Port 3310 is reserved.' >&2
  exit 2
fi
if [[ $1 =~ ^(up|reset)$ && ( $PUBLIC_ORIGIN == https://* || $PARENT_ORIGIN == https://* ) ]]; then
  if [[ -z ${D3_DEMO_PROXY_IP:-} ]]; then
    echo 'Set D3_DEMO_PROXY_IP to the proxy peer address for HTTPS origins.' >&2
    exit 2
  fi
fi
# All visitor state is disposable. Docker local volumes enforce these limits
# at the filesystem, including for PDFs persisted inside PostgreSQL.
export D3_DEMO_DATABASE_SIZE=384m D3_DEMO_AUX_SIZE=64m D3_DEMO_MAIL_SIZE=64m
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
project="dnevnik3-public-$D3_RUN_ID"
export D3_PUBLIC_DEMO=1 D3_BUILD=demo D3_ARCHIVE_MODE=off DEMO_TEST_PUSH=
export DNEVNIK3_APP_IMAGE="$project-app" DNEVNIK3_DB_IMAGE="$project-db"
compose=(docker compose --env-file "$env_file" --project-name "$project" -f compose.yaml -f deploy/compose.public-demo.yaml)
if [[ $1 == reset ]]; then
  (
    flock --exclusive 9
    # Require prebuilt images before removing any state.
    docker image inspect "$DNEVNIK3_APP_IMAGE" "$DNEVNIK3_DB_IMAGE" "$project-pgbouncer" "$project-renderer" >/dev/null
    "${compose[@]}" down -v --remove-orphans
    "${compose[@]}" up -d --no-build --wait --wait-timeout 180
    for ((attempt=0;attempt<30;attempt++)); do
      if "${compose[@]}" exec -T api-staff node -e "Promise.all(['api-staff','api-parent'].map(async host=>{
        const response=await fetch('http://'+host+':8080/readyz',{signal:AbortSignal.timeout(2000)});
        if (!response.ok) process.exitCode=1;
      })).catch(()=>{process.exitCode=1})"; then
        exit 0
      fi
      sleep 1
    done
    echo 'The public demo APIs did not become ready after the reset.' >&2
    exit 1
  ) 9>"$env_file.reset.lock"
else
  exec "${compose[@]}" "$@"
fi
