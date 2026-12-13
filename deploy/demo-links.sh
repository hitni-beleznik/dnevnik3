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
if [[ ${1:-} == --m2 || ${1:-} == --m3 || ${1:-} == --m4 ]]; then
  while IFS='|' read -r role link; do
    case "$role" in
      first-grade) printf 'Први разред: %s/#setup=%s\n' "$origin" "$link" ;;
      director) printf 'Директор:    %s/#setup=%s\n' "$origin" "$link" ;;
      coordinator) printf "Координатор: %s/#setup=%s\n" "$origin" "$link" ;;
      support) printf "Стручна служба: %s/#setup=%s\n" "$origin" "$link" ;;
      inspector) printf "Просветни саветник: %s/#setup=%s\n" "$origin" "$link" ;;
      secretary) [[ ${1:-} != --m4 ]] || printf 'Секретар:    %s/#setup=%s\n' "$origin" "$link" ;;
      intake) [[ ${1:-} != --m4 ]] || printf 'Секретар школе пријема: %s/#setup=%s\n' "$origin" "$link" ;;
      learner) printf 'Ученик:      %s/?plane=parent#setup=%s\n' "$parent_origin" "$link" ;;
    esac
  done < <(docker compose exec -T pg-primary psql -X -v ON_ERROR_STOP=1 -At -U postgres \
    -c 'select * from app.provision_m2_demo_links()')
fi
