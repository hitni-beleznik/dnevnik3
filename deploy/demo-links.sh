#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
origin=${PUBLIC_ORIGIN:-http://localhost:${WEB_PORT:-3000}}
parent_origin=${PARENT_ORIGIN:-http://parent.localhost:${WEB_PORT:-3000}}
IFS='|' read -r setup invite < <(
  docker compose exec -T pg-primary psql -X -v ON_ERROR_STOP=1 -At -U postgres     -c 'select * from app.provision_demo_links()'
)
printf 'Наставник: %s/#setup=%s\n' "$origin" "$setup"
if [[ -n $invite ]]; then
  printf 'Родитељ:   %s/?plane=parent#invite=%s\n' "$parent_origin" "$invite"
else
  printf 'Родитељски позив је искоришћен. За исти налог употребите приступни кључ.\n'
fi
