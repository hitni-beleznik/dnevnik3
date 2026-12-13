#!/usr/bin/env bash
set -euo pipefail

command -v rg >/dev/null || { echo 'Missing prerequisite: ripgrep (rg). Install it, see README.' >&2; exit 1; }

reject_matches() {
  local result=0
  rg -l "$@" || result=$?
  if (( result != 1 )); then echo 'Security grep failed' >&2; exit 1; fi
}

VERIFY_OUTPUT=$(realpath "${VERIFY_OUTPUT:-test-results}")
case $1 in
  source)
    reject_matches --hidden -g '!.git' -g '!pnpm-lock.yaml' -g '!verify-security.sh' \
      -e '-----BEGIN ([A-Z0-9 ]+ )?PRIVATE KEY-----|\b(AKIA|ASIA)[A-Z0-9]{16}\b|\bgh[pousr]_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b|\bxox[baprs]-[A-Za-z0-9-]{15,}\b|\bsk_(live|test)_[a-zA-Z0-9]{20,}\b' .
    pnpm audit --prod --audit-level high
    pnpm list --recursive --prod --depth Infinity --json | node deploy/sbom.mjs >"$VERIFY_OUTPUT/dnevnik3.cdx.json"
    docker run --rm --read-only --tmpfs /tmp --mount "type=bind,source=$VERIFY_OUTPUT,target=/artifacts,readonly" \
      ghcr.io/google/osv-scanner:v2.7.1@sha256:a70ffffc2bfd33482953e5d6b64c6fcdb30239717a07b0f0d3ab2859ce3e4cde \
      scan source --data-source=native -L /artifacts/dnevnik3.cdx.json | tee "$VERIFY_OUTPUT/osv.log"
    ;;
  bundle)
    location=$(mktemp -d)
    trap 'rm -rf -- "$location"' EXIT
    docker compose cp web:/app/apps/web/out/. "$location"
    reject_matches -g '*.js' -g '*.html' \
      -e 'postgres(ql)?://|redis://|MAIL_LINK_KEY|SMTP_PASSWORD|AUTH(_STANDBY)?_DB|STAFF_DB|PARENT_DB|STANDBY_DB|JOBS_DB|demo-(staff|auth|parent|sync|jobs)|local-demo-admin' \
      "$location"
    # Next may retain public build flags and NODE_ENV in framework code.
    reject_matches -P -g '*.js' -e 'process\.env\.(?!(?:NEXT_PUBLIC_[A-Z0-9_]+|NODE_ENV)\b)[A-Z][A-Z_0-9]*' "$location"
    ;;
  logs)
    test -s "$VERIFY_REDACTION_FILE"
    reject_matches -F -f "$VERIFY_REDACTION_FILE" -e 'Јована' -e 'Звездарић' -e 'Лана Лугарић' -e 'Тања Искрић' \
      -e 'nastavnik@example.invalid' -e 'Синтетички разлог' "$2"
    ;;
  *) exit 2 ;;
esac
