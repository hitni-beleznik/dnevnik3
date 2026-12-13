#!/usr/bin/env bash
set -euo pipefail
if (( $# != 1 )); then
  echo "Usage: $0 ENV_FILE" >&2
  exit 2
fi
exec "$(dirname -- "${BASH_SOURCE[0]}")/demo-stack.sh" "$1" reset
